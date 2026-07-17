const { app, BrowserWindow, ipcMain, desktopCapturer, dialog, session } = require('electron');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');

// Bundled ffmpeg (ffmpeg-static). In a packaged build the binary lives inside
// app.asar, which can't be executed — it's unpacked to app.asar.unpacked, so
// rewrite the path. In dev (unpacked) the path is already correct.
let ffmpegPath = require('ffmpeg-static');
if (ffmpegPath && ffmpegPath.includes('app.asar')) {
  ffmpegPath = ffmpegPath.replace('app.asar', 'app.asar.unpacked');
}

// Lightweight diagnostics — only active when debugging (VSL_HEADLESS/VSL_DEBUG),
// so normal launches don't drop a log file in the project folder.
const DEBUG = !!(process.env.VSL_HEADLESS || process.env.VSL_DEBUG);
const DIAG_FILE = path.join(__dirname, 'vsl-diag.log');
function diag(m) {
  if (!DEBUG) return;
  try { fs.appendFileSync(DIAG_FILE, `${new Date().toISOString()} ${m}\n`); } catch (_) {}
}
diag('=== main.js module loaded ===');

let win;

// Running from a local drive, full GPU acceleration works. (The old network
// share P:\ = \\NEXUS couldn't launch Chromium's GPU process and needed
// software rendering; keeping the app on a local disk avoids that entirely.)
// Set VSL_SOFTWARE=1 to force software rendering on a machine where the GPU
// process still won't start.
if (process.env.VSL_SOFTWARE) {
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch('disable-gpu');
  app.commandLine.appendSwitch('in-process-gpu');
}

// Single-instance lock: if the app is already running, a second launch just
// focuses the existing window instead of opening a duplicate that fights over
// the camera (only one app can hold a webcam) and shows a false "camera locked".
if (!app.requestSingleInstanceLock()) {
  app.quit();
  return;
}
app.on('second-instance', () => {
  const w = BrowserWindow.getAllWindows()[0];
  if (w) { if (w.isMinimized()) w.restore(); w.focus(); }
});

function createWindow() {
  win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1100,
    minHeight: 720,
    backgroundColor: '#0e0f13',
    title: 'Talking Heads — VSL Studio',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  win.setMenuBarVisibility(false);
  win.loadFile('index.html');

  // The hidden offscreen deck window would otherwise keep the app alive as a
  // headless zombie after the main window closes ('window-all-closed' never
  // fires while it exists).
  win.on('closed', () => destroyDeck());

  // Takes exist only in memory until saved — never let the window close while
  // unsaved takes exist without an explicit, eyes-open confirmation.
  let allowClose = false;
  win.on('close', (e) => {
    if (allowClose) return;
    e.preventDefault();
    win.webContents.executeJavaScript('window.__unsavedTakeCount ? window.__unsavedTakeCount() : 0')
      .catch(() => 0)
      .then(async (n) => {
        if (n > 0) {
          const { response } = await dialog.showMessageBox(win, {
            type: 'warning',
            buttons: ['Go back — let me save', 'Close anyway (delete takes)'],
            defaultId: 0,
            cancelId: 0,
            title: 'Unsaved takes',
            message: n === 1 ? 'You have 1 UNSAVED take.' : `You have ${n} UNSAVED takes.`,
            detail: 'Takes live only inside the app until you press Save. If you close now they are deleted permanently.'
          });
          if (response !== 1) return;
        }
        allowClose = true;
        win.close();
      });
  });

  // Diagnostics: write renderer lifecycle + console to a log file (stdout is
  // block-buffered through npm, so a file is more reliable to inspect).
  diag('main: window created');
  win.webContents.on('did-finish-load', () => diag('renderer: finished loading'));
  win.webContents.on('did-fail-load', (_e, code, desc) => diag(`renderer: FAILED load ${code} ${desc}`));
  win.webContents.on('render-process-gone', (_e, d) => diag(`renderer: gone ${d.reason}`));
  win.webContents.on('console-message', (_e, level, message, line, src) => {
    diag(`renderer-console: ${message}` + (src ? ` (${src}:${line})` : ''));
  });
}

app.whenReady().then(() => {
  // Grant camera / microphone / screen-capture to our own local app. Without
  // this, Electron silently denies getUserMedia and the camera never connects.
  session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(true));
  session.defaultSession.setPermissionCheckHandler(() => true);

  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

ipcMain.handle('get-version', () => app.getVersion());

// Return every capturable screen + window so the renderer can show a picker.
ipcMain.handle('get-sources', async () => {
  const sources = await desktopCapturer.getSources({
    types: ['screen', 'window'],
    thumbnailSize: { width: 320, height: 180 },
    fetchWindowThumbnails: true
  });
  return sources.map((s) => ({
    id: s.id,
    name: s.name,
    isScreen: s.id.startsWith('screen'),
    thumbnail: s.thumbnail && !s.thumbnail.isEmpty() ? s.thumbnail.toDataURL() : null,
    appIcon: s.appIcon && !s.appIcon.isEmpty() ? s.appIcon.toDataURL() : null
  }));
});

// ---------- HTML slide deck (rendered offscreen, composited by the renderer) ----------
// The deck loads in a hidden offscreen BrowserWindow. Every repaint streams to
// the renderer as a data URL, which draws it into the recording canvas on the
// "screen" side. Navigation is driven by teleprompter cues via 'deck-command'.
let deckWin = null;

function destroyDeck() {
  if (deckWin && !deckWin.isDestroyed()) deckWin.destroy();
  deckWin = null;
}
app.on('before-quit', destroyDeck);

function deckSendKey(wc, keyCode) {
  wc.sendInputEvent({ type: 'keyDown', keyCode });
  wc.sendInputEvent({ type: 'keyUp', keyCode });
}

ipcMain.handle('deck-open', async (_evt, size) => {
  const defaultDir = 'M:\\talkingheads-funnel';
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    title: 'Choose an HTML slide deck',
    defaultPath: fs.existsSync(defaultDir) ? defaultDir : undefined,
    filters: [{ name: 'HTML slide deck', extensions: ['html', 'htm'] }],
    properties: ['openFile']
  });
  if (canceled || !filePaths.length) return { ok: false };

  // Create the offscreen window ALREADY sized to the pane it will fill, so the
  // deck's responsive layout fits correctly on its very first paint — no visible
  // re-fit when it appears.
  const w0 = size && size.width ? Math.max(480, Math.min(1920, Math.round(size.width))) : 1080;
  const h0 = size && size.height ? Math.max(480, Math.min(1920, Math.round(size.height))) : 1080;

  destroyDeck();
  deckWin = new BrowserWindow({
    show: false,
    width: w0,
    height: h0,
    webPreferences: { offscreen: true, contextIsolation: true, nodeIntegration: false }
  });
  deckWin.webContents.setFrameRate(10); // slides are static; paints only fire on change
  deckWin.webContents.on('paint', (_e, _dirty, image) => {
    if (win && !win.isDestroyed()) win.webContents.send('deck-frame', image.toDataURL());
  });
  try {
    await deckWin.loadURL(pathToFileURL(filePaths[0]).href);
  } catch (err) {
    destroyDeck();
    return { ok: false, error: String(err) };
  }
  deckWin.webContents.invalidate();
  diag(`deck: loaded ${filePaths[0]}`);
  return { ok: true, name: path.basename(filePaths[0]) };
});

ipcMain.handle('deck-close', () => { destroyDeck(); return { ok: true }; });

// Force a fresh paint of the deck — used when the layout is about to reveal it.
ipcMain.handle('deck-refresh', () => {
  if (!deckWin || deckWin.isDestroyed()) return { ok: false };
  deckWin.webContents.invalidate();
  return { ok: true };
});

// Resize the offscreen deck window to match the canvas region it is drawn into,
// so vh/vw-based decks (e.g. vertical 9:16 decks) lay out for the real shape
// instead of being letterboxed inside a fixed 16:9 render.
ipcMain.handle('deck-resize', (_e, { width, height }) => {
  if (!deckWin || deckWin.isDestroyed()) return { ok: false, changed: false };
  const w = Math.max(480, Math.min(1920, Math.round(width) || 1920));
  const h = Math.max(480, Math.min(1920, Math.round(height) || 1080));
  const [cw, ch] = deckWin.getSize();
  if (cw === w && ch === h) return { ok: true, changed: false };
  deckWin.setSize(w, h);
  // The deck re-fits on a ~100ms debounce after resize; force a clean repaint
  // once it has settled so the frame we stream out is already correctly sized.
  deckWin.webContents.invalidate();
  const wc = deckWin.webContents;
  setTimeout(() => { if (!wc.isDestroyed()) wc.invalidate(); }, 160);
  return { ok: true, changed: true };
});

// action: 'fwd' | 'back' | 'goto' (n = 1-based slide number)
ipcMain.handle('deck-command', async (_e, cmd) => {
  if (!deckWin || deckWin.isDestroyed()) return { ok: false };
  const wc = deckWin.webContents;
  try {
    if (cmd.action === 'goto') {
      const n = Math.max(1, parseInt(cmd.n, 10) || 1);
      await wc.executeJavaScript(`typeof go==='function' ? (go(${n - 1}, false), 1) : 0`);
    } else if (cmd.action === 'back') {
      const handled = await wc.executeJavaScript(`typeof back==='function' ? (back(), 1) : 0`);
      if (!handled) deckSendKey(wc, 'Left');
    } else {
      const handled = await wc.executeJavaScript(`typeof fwd==='function' ? (fwd(), 1) : 0`);
      if (!handled) deckSendKey(wc, 'Right');
    }
  } catch (_) {
    // Deck without our helpers (e.g. reveal.js) — fall back to arrow keys.
    deckSendKey(wc, cmd.action === 'back' ? 'Left' : 'Right');
  }
  wc.invalidate();
  return { ok: true };
});

// Save a recorded take to disk via a native Save As dialog.
// Save a take — always deliver an edit-ready .mp4 (constant-frame-rate H.264 +
// AAC), conforming the raw MediaRecorder capture (which is VFR + Opus-in-MP4 and
// imports choppy/silent into Premiere) with the bundled ffmpeg. Diagnosed by TW
// 2026-07-14; see M:\talkingheads-funnel\VSL-STUDIO-FIX-SPEC.md.
// Pick a default save folder (persisted on the renderer side).
ipcMain.handle('choose-save-folder', async () => {
  const res = await dialog.showOpenDialog(win, {
    title: 'Choose where recordings are saved',
    properties: ['openDirectory', 'createDirectory']
  });
  if (res.canceled || !res.filePaths[0]) return { folder: null };
  return { folder: res.filePaths[0] };
});

// Never overwrite: if the target exists, append " (2)", " (3)"…
function uniquePath(p) {
  if (!fs.existsSync(p)) return p;
  const dir = path.dirname(p), ext = path.extname(p), base = path.basename(p, ext);
  let i = 2;
  while (fs.existsSync(path.join(dir, `${base} (${i})${ext}`))) i++;
  return path.join(dir, `${base} (${i})${ext}`);
}

ipcMain.handle('save-video', async (_evt, { buffer, defaultName, ext, saveDir }) => {
  const outName = String(defaultName || 'VSL-take').replace(/\.(webm|mp4)$/i, '') + '.mp4';

  // If a valid default folder is set, save straight there (no dialog). Otherwise
  // (or if the folder is gone/unwritable) fall back to the Save dialog.
  let filePath = null;
  if (saveDir) {
    try {
      if (fs.statSync(saveDir).isDirectory()) filePath = uniquePath(path.join(saveDir, outName));
    } catch (_) { filePath = null; }
  }
  if (!filePath) {
    const r = await dialog.showSaveDialog(win, {
      title: 'Save VSL take (edit-ready MP4)',
      defaultPath: saveDir ? path.join(saveDir, outName) : outName,
      filters: [{ name: 'MP4 video', extensions: ['mp4'] }]
    });
    if (r.canceled || !r.filePath) return { saved: false };
    filePath = r.filePath;
  }

  const tmp = path.join(os.tmpdir(), `vsl-raw-${Date.now()}.${ext || 'webm'}`);
  await fs.promises.writeFile(tmp, Buffer.from(buffer));
  try {
    await conform(tmp, filePath);
    return { saved: true, filePath };
  } catch (err) {
    // Never lose a take: drop the raw capture next to the target so it's recoverable.
    const rawOut = filePath.replace(/\.mp4$/i, '') + `-RAW.${ext || 'webm'}`;
    try { await fs.promises.copyFile(tmp, rawOut); } catch (_) {}
    diag(`conform failed: ${err}`);
    return { saved: false, error: String(err), rawSaved: rawOut };
  } finally {
    fs.promises.unlink(tmp).catch(() => {});
  }
});

// VFR + Opus  ->  constant 30fps H.264 + AAC, faststart for instant editor scrub.
function conform(input, output) {
  return new Promise((resolve, reject) => {
    if (!ffmpegPath) return reject(new Error('ffmpeg binary not found (run npm install)'));
    const args = [
      '-y', '-i', input,
      '-fps_mode', 'cfr', '-r', '30',
      '-c:v', 'libx264', '-preset', 'fast', '-crf', '18', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '192k',
      '-movflags', '+faststart',
      output
    ];
    const ff = spawn(ffmpegPath, args, { windowsHide: true });
    let err = '';
    ff.stderr.on('data', (d) => { err += d; });
    ff.on('error', reject);
    ff.on('close', (code) => code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}\n${err.slice(-1500)}`)));
  });
}

// ---------- PowerPoint remote control (Pro) ----------
// Drives a RUNNING PowerPoint slideshow via COM — the teleprompter's [NEXT]/[SLIDE n]
// cues become View.Next / View.GotoSlide. Verified: .Next steps bullet builds one at
// a time, then advances the slide — i.e. exactly the space bar. No window focus needed.
// The user runs their .pptx as a windowed slideshow and captures that window as the
// screen source; only the advancing is remoted here.
function pptCommand(inner) {
  return new Promise((resolve) => {
    const ps =
      "try { $p=[Runtime.InteropServices.Marshal]::GetActiveObject('PowerPoint.Application'); " +
      "if ($p.SlideShowWindows.Count -lt 1) { 'ERR:NO_SHOW' } else { $v=$p.SlideShowWindows.Item(1).View; " +
      inner + "; 'OK' } } catch { 'ERR:' + $_.Exception.Message }";
    let child;
    try {
      child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true });
    } catch (e) {
      return resolve({ ok: false, error: String(e) });
    }
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', (e) => resolve({ ok: false, error: String(e) }));
    child.on('close', () => {
      const t = out.trim();
      if (t.endsWith('OK')) return resolve({ ok: true });
      if (t.includes('ERR:NO_SHOW')) return resolve({ ok: false, error: 'NO_SHOW' });
      resolve({ ok: false, error: t.replace(/^ERR:/, '') || 'PowerPoint not reachable' });
    });
  });
}
ipcMain.handle('ppt-next', () => pptCommand('$v.Next()'));
ipcMain.handle('ppt-prev', () => pptCommand('$v.Previous()'));
ipcMain.handle('ppt-goto', (_e, n) => pptCommand(`$v.GotoSlide(${Math.max(1, parseInt(n, 10) || 1)})`));
ipcMain.handle('ppt-check', () => pptCommand('$null=$v.CurrentShowPosition'));
