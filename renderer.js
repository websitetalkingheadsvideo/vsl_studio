'use strict';

// ---------- Element refs ----------
const $ = (id) => document.getElementById(id);
const canvas = $('preview');
const ctx = canvas.getContext('2d');

// Hidden video elements that hold the live source streams.
function makeVideoEl() {
  const v = document.createElement('video');
  v.muted = true;
  v.autoplay = true;
  v.playsInline = true;
  return v;
}
const screenVideo = makeVideoEl();
const cameraVideo = makeVideoEl();

// ---------- State ----------
const state = {
  mode: 'split',         // 'split' | 'camera' | 'screen'
  deckFit: 'fill',       // 'fill' = reflow deck to pane · 'fit' = keep native shape, letterbox
  orientation: '16:9',   // '16:9' | '9:16'
  camFrac: 0.5,          // fraction of split dimension for the camera
  swap: false,           // camera first (left/top) instead of screen
  pip: { x: 0.68, y: 0.64, w: 0.28 }, // picture-in-picture bubble — position + width as fractions of the canvas
  mirror: false,         // mirror camera in preview + recording
  bg: '#000000',
  countdown: 3,
  screenSourceId: null,
  screenSourceName: null,
  recording: false,
  takeCounter: 0
};

// ---------- Licensing tier (Phase 0) ----------
// Two products: Basic (bundled with the VSL script package) and Pro (paid upgrade).
// Pro = the full app; Basic = core recorder only. Phase 1 wires TIER to the validated
// Keygen license; for now it defaults to Pro so nothing changes for current users.
// Dev/testing: localStorage 'vsl.tier' = 'basic' previews the Basic gating.
function resolveTier() {
  try { const t = localStorage.getItem('vsl.tier'); if (t === 'basic' || t === 'pro') return t; } catch (_) {}
  return (window.__VSL_TIER === 'basic') ? 'basic' : 'pro';
}
const TIER = resolveTier();
const IS_PRO = TIER === 'pro';
// Entitlements the UI and logic both read. Basic has none of these.
const ENT = {
  layoutModes:  IS_PRO,  // full-screen camera / full-screen visual (Basic = locked to split)
  swapAndRatio: IS_PRO,  // swap sides + split-ratio slider (Basic = fixed 50/50)
  slideDeck:    IS_PRO,  // load + control an HTML slide deck
  cues:         IS_PRO,  // teleprompter show-control cues
  watermarkCtl: IS_PRO,  // turn watermark off / upload own logo (Basic = TH mark locked on)
  promptSize:   IS_PRO,  // resize the teleprompter overlay (width + depth)
  pptControl:   IS_PRO   // drive an external PowerPoint slideshow from the script cues
};
// When on, teleprompter [NEXT]/[SLIDE n] cues drive a running PowerPoint slideshow
// (via COM) instead of the built-in HTML deck. The PPT window is captured as the
// screen source; only the advancing is remoted.
let pptMode = false;
// Basic: watermark forced ON. Pro: remember the user's choice (default OFF = clean).
try { state.watermarkOn = IS_PRO ? (localStorage.getItem('vsl.watermarkOn') === '1') : true; }
catch (_) { state.watermarkOn = !IS_PRO; }

// Hide Pro-only controls in Basic and label the tier. The logic guards elsewhere are
// the real gate; this just keeps the UI honest (no dead/locked buttons to poke at).
function applyTierUI() {
  const badge = document.getElementById('appTier');
  if (badge) badge.textContent = IS_PRO ? 'PRO' : 'BASIC';
  if (IS_PRO) return;
  document.body.classList.add('tier-basic');
  // Basic is locked to split — remove full-screen camera / full-screen visual options.
  document.querySelectorAll('.seg-btn[data-mode="camera"], .seg-btn[data-mode="screen"], .seg-btn[data-mode="pip"]').forEach((b) => b.remove());
  // Swap sides + split-ratio slider are Pro.
  [document.getElementById('ratio'), document.getElementById('swapSides')].forEach((el) => {
    if (el && el.closest('.field')) el.closest('.field').classList.add('hidden');
  });
  // Hide the Pro groups entirely (each wraps its Pro-only controls).
  ['grpDeck', 'grpPpt', 'grpWatermark', 'grpCues', 'promptSizeField'].forEach((id) => {
    const el = document.getElementById(id); if (el) el.classList.add('hidden');
  });
  // One small note where the layout modes were.
  const seg = document.querySelector('.seg-vert');
  if (seg && !document.getElementById('layoutProHint')) {
    const p = document.createElement('p');
    p.id = 'layoutProHint';
    p.className = 'chosen muted';
    p.style.marginTop = '10px';
    p.innerHTML = 'Full-screen modes, swap, split ratio, slide decks &amp; script cues are <b>Pro</b> features.';
    seg.parentNode.appendChild(p);
  }
}
applyTierUI();

let screenStream = null;
let cameraStream = null;
let micStream = null;
let mediaRecorder = null;
let recordedChunks = [];
let recStartTs = 0;
let recTimer = null;

// ---------- Canvas sizing ----------
function applyCanvasSize() {
  if (state.orientation === '16:9') {
    canvas.width = 1920; canvas.height = 1080;
  } else {
    canvas.width = 1080; canvas.height = 1920;
  }
}
applyCanvasSize();

// Draw a video into a region using object-fit: cover, with optional mirror.
function drawCover(video, x, y, w, h, mirror) {
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw || !vh) return;
  const scale = Math.max(w / vw, h / vh);
  const dw = vw * scale, dh = vh * scale;
  const dx = x + (w - dw) / 2, dy = y + (h - dh) / 2;
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();
  if (mirror) {
    // Flip horizontally about the region's own center: X' = (2x + w) - X.
    ctx.translate(2 * x + w, 0);
    ctx.scale(-1, 1);
  }
  ctx.drawImage(video, dx, dy, dw, dh);
  ctx.restore();
}

function regions() {
  const W = canvas.width, H = canvas.height;
  if (state.orientation === '16:9') {
    const camW = Math.round(W * state.camFrac);
    const scrW = W - camW;
    const camFirst = state.swap;
    return {
      screen: { x: camFirst ? camW : 0, y: 0, w: scrW, h: H },
      camera: { x: camFirst ? 0 : scrW, y: 0, w: camW, h: H }
    };
  } else {
    const camH = Math.round(H * state.camFrac);
    const scrH = H - camH;
    const camFirst = state.swap; // camera on top when swapped
    return {
      camera: { x: 0, y: camFirst ? 0 : scrH, w: W, h: camH },
      screen: { x: 0, y: camFirst ? camH : 0, w: W, h: scrH }
    };
  }
}

// ---------- Picture-in-picture (Pro): movable camera bubble over the presentation ----------
try { const s = JSON.parse(localStorage.getItem('vsl.pip') || 'null'); if (s && typeof s.w === 'number') state.pip = s; } catch (_) {}
function savePip() { try { localStorage.setItem('vsl.pip', JSON.stringify(state.pip)); } catch (_) {} }

// Bubble rect in canvas pixels, clamped inside the frame. Height follows camera aspect.
function pipRectPx() {
  const W = canvas.width, H = canvas.height;
  const vw = cameraVideo.videoWidth || 16, vh = cameraVideo.videoHeight || 9;
  let w = Math.round(Math.max(0.12, Math.min(0.6, state.pip.w)) * W);
  let h = Math.round(w * (vh / vw));
  w = Math.min(w, W); h = Math.min(h, H);
  let x = Math.round(state.pip.x * W), y = Math.round(state.pip.y * H);
  x = Math.max(0, Math.min(x, W - w));
  y = Math.max(0, Math.min(y, H - h));
  return { x, y, w, h };
}
function drawPip() {
  const v = cameraVideo, vw = v.videoWidth, vh = v.videoHeight;
  if (!vw || !vh) return;
  const p = pipRectPx();
  const scale = Math.max(p.w / vw, p.h / vh);
  const dw = vw * scale, dh = vh * scale;
  const dx = p.x + (p.w - dw) / 2, dy = p.y + (p.h - dh) / 2;
  const r = Math.min(20, p.w * 0.09, p.h * 0.09);
  const path = () => { ctx.beginPath(); if (ctx.roundRect) ctx.roundRect(p.x, p.y, p.w, p.h, r); else ctx.rect(p.x, p.y, p.w, p.h); };
  ctx.save(); path(); ctx.clip();
  if (state.mirror) { ctx.translate(2 * p.x + p.w, 0); ctx.scale(-1, 1); }
  ctx.drawImage(v, dx, dy, dw, dh);
  ctx.restore();
  // border + shadow so it reads as a floating overlay
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.5)'; ctx.shadowBlur = 22;
  path();
  ctx.lineWidth = Math.max(2, p.w * 0.008);
  ctx.strokeStyle = 'rgba(255,255,255,0.85)';
  ctx.stroke();
  ctx.restore();
}

// Drag to reposition — the preview is CSS-scaled, so map client coords to real canvas pixels.
function canvasCoords(e) {
  const rect = canvas.getBoundingClientRect();
  return {
    cx: (e.clientX - rect.left) * (canvas.width / rect.width),
    cy: (e.clientY - rect.top) * (canvas.height / rect.height)
  };
}
let pipDrag = null;
canvas.addEventListener('pointerdown', (e) => {
  if (state.mode !== 'pip' || !cameraStream) return;
  const { cx, cy } = canvasCoords(e), p = pipRectPx();
  if (cx >= p.x && cx <= p.x + p.w && cy >= p.y && cy <= p.y + p.h) {
    pipDrag = { dx: cx - p.x, dy: cy - p.y };
    try { canvas.setPointerCapture(e.pointerId); } catch (_) {}
    canvas.style.cursor = 'grabbing';
  }
});
canvas.addEventListener('pointermove', (e) => {
  if (state.mode !== 'pip' || !cameraStream) return;
  const { cx, cy } = canvasCoords(e);
  if (!pipDrag) {
    const p = pipRectPx();
    canvas.style.cursor = (cx >= p.x && cx <= p.x + p.w && cy >= p.y && cy <= p.y + p.h) ? 'grab' : 'default';
    return;
  }
  const W = canvas.width, H = canvas.height, p = pipRectPx();
  let x = cx - pipDrag.dx, y = cy - pipDrag.dy;
  x = Math.max(0, Math.min(x, W - p.w)); y = Math.max(0, Math.min(y, H - p.h));
  state.pip.x = x / W; state.pip.y = y / H;
});
function endPipDrag(e) {
  if (!pipDrag) return;
  pipDrag = null; canvas.style.cursor = 'grab'; savePip();
  try { canvas.releasePointerCapture(e.pointerId); } catch (_) {}
}
canvas.addEventListener('pointerup', endPipDrag);
canvas.addEventListener('pointercancel', endPipDrag);

// ---------- Watermark (baked into the recording) ----------
// Uses a logo file (watermark.png beside the app) if present; otherwise a clean
// text mark so it's visible immediately. Drawn onto the canvas, so it appears in
// the live preview AND is burned into every exported video (can't be stripped).
const watermarkImg = new Image();
let watermarkReady = false;
watermarkImg.onload = () => { watermarkReady = watermarkImg.naturalWidth > 0; };
watermarkImg.onerror = () => { watermarkReady = false; };
watermarkImg.src = 'watermark.png';

// Pro-only: a user-uploaded logo used in place of the Talking Heads mark.
const customLogoImg = new Image();
let customLogoReady = false;
customLogoImg.onload = () => { customLogoReady = customLogoImg.naturalWidth > 0; };
customLogoImg.onerror = () => { customLogoReady = false; };
// Set/clear the Pro custom logo (persisted so it survives restarts). Pro only.
function setCustomLogo(dataUrl) {
  if (!ENT.watermarkCtl) return;
  if (dataUrl) {
    customLogoImg.src = dataUrl;
    try { localStorage.setItem('vsl.logo', dataUrl); } catch (_) {}
  } else {
    customLogoReady = false;
    customLogoImg.removeAttribute('src');
    try { localStorage.removeItem('vsl.logo'); } catch (_) {}
  }
}

function drawWatermark() {
  // Basic: the Talking Heads mark is always on and can't be removed.
  // Pro: the user toggles it (state.watermarkOn) and may supply their own logo.
  const show = IS_PRO ? state.watermarkOn : true;
  if (!show) return;
  const W = canvas.width, H = canvas.height;
  const pad = Math.round(W * 0.022);
  const logo = (IS_PRO && customLogoReady) ? customLogoImg
             : (watermarkReady ? watermarkImg : null);
  ctx.save();
  if (logo) {
    const wmW = Math.round(W * 0.20);
    const wmH = Math.round(wmW * (logo.naturalHeight / logo.naturalWidth));
    ctx.globalAlpha = 0.85;
    ctx.shadowColor = 'rgba(0,0,0,0.45)';
    ctx.shadowBlur = 10;
    ctx.drawImage(logo, W - wmW - pad, H - wmH - pad, wmW, wmH);
  } else {
    const fs = Math.round(H * 0.034);
    ctx.font = `700 ${fs}px -apple-system, "Segoe UI", Arial, sans-serif`;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'bottom';
    ctx.globalAlpha = 0.9;
    ctx.fillStyle = '#ffffff';
    ctx.shadowColor = 'rgba(0,0,0,0.7)';
    ctx.shadowBlur = 8;
    ctx.shadowOffsetY = 2;
    ctx.fillText('Talking Heads VSL', W - pad, H - pad);
  }
  ctx.restore();
}

// ---------- Slide deck (frames streamed from the offscreen deck window) ----------
let deckActive = false;
let deckReady = false;
// Freshness bookkeeping: a deck command "owes" us a frame until one decodes.
// Comparing counters (not timestamps) keeps this immune to clock weirdness.
let deckCmdSeq = 0;    // bumped when a slide command is sent
let deckFrameSeq = 0;  // set to the owed seq once a frame decodes
// After a resize, the deck re-fits on a ~100ms debounce. Frames that decode
// before it settles are the WRONG size — ignore them for reveal purposes so we
// never flip the deck into view mid-re-fit.
let deckResizeAt = 0;
const DECK_SETTLE_MS = 130;
function markDeckResize() { deckResizeAt = performance.now(); }
const deckImage = new Image();
deckImage.onload = () => {
  deckReady = true;
  deckFrameSeq = deckCmdSeq;
  // A fresh slide frame just decoded. Release a waiting layout switch only once
  // the deck has settled after any recent resize (else we'd reveal a stale size).
  if (typeof applyPendingMode === 'function' && (performance.now() - deckResizeAt) >= DECK_SETTLE_MS) {
    applyPendingMode();
  }
};

// Single funnel for all deck navigation so freshness tracking can't be bypassed.
function sendDeckCommand(cmd) {
  if (!deckActive || !window.vsl || !window.vsl.deckCommand) return;
  deckCmdSeq++;
  window.vsl.deckCommand(cmd);
}
if (window.vsl && window.vsl.onDeckFrame) {
  window.vsl.onDeckFrame((dataURL) => { deckImage.src = dataURL; });
}

// contain-fit (letterbox) — slides must never be cropped.
function drawContain(img, x, y, w, h) {
  const iw = img.naturalWidth || img.videoWidth, ih = img.naturalHeight || img.videoHeight;
  if (!iw || !ih) return;
  const scale = Math.min(w / iw, h / ih);
  const dw = iw * scale, dh = ih * scale;
  ctx.drawImage(img, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
}

// The "screen side" shows the slide deck when one is loaded, else the captured screen.
function drawScreenSide(x, y, w, h) {
  if (deckActive && deckReady) drawContain(deckImage, x, y, w, h);
  else if (screenStream) drawCover(screenVideo, x, y, w, h, false);
}

// Pixel size the offscreen deck window should be to fill the pane it occupies in
// a given mode — so a vertical deck fills a vertical pane instead of letterboxing.
function deckTargetSize(mode) {
  mode = mode || state.mode;
  // "Fit" mode: render the deck at the video's native aspect always, so it keeps
  // its designed shape and the canvas letterboxes it into whatever pane.
  if (state.deckFit === 'fit') {
    return state.orientation === '9:16' ? { width: 1080, height: 1920 } : { width: 1920, height: 1080 };
  }
  // "Fill" mode: shape the deck to the actual pane so it fills edge to edge.
  let w, h;
  if (mode === 'screen' || mode === 'pip') {
    w = canvas.width; h = canvas.height; // presentation fills the whole frame
  } else {
    const r = regions();
    w = r.screen.w; h = r.screen.h;
  }
  const scale = Math.min(1920 / w, 1920 / h, 1); // stay within the 480–1920 window cap
  return { width: Math.round(w * scale), height: Math.round(h * scale) };
}

// The size the offscreen deck window is currently at (renderer's view of it).
let deckSize = { width: 0, height: 0 };

// Resize the deck to a mode's pane only if it actually differs. Returns true
// when a resize was issued (so callers know a fresh, re-fit frame is coming).
function resizeDeckTo(mode) {
  if (!deckActive || !window.vsl || !window.vsl.deckResize) return false;
  const t = deckTargetSize(mode);
  if (t.width === deckSize.width && t.height === deckSize.height) return false;
  deckSize = t;
  markDeckResize();
  window.vsl.deckResize(t);
  return true;
}

// Called whenever mode / orientation / split ratio changes so the deck stays
// shaped like its pane.
function syncDeckSize() { resizeDeckTo(state.mode); }

function drawFrame() {
  const W = canvas.width, H = canvas.height;
  ctx.fillStyle = state.bg;
  ctx.fillRect(0, 0, W, H);
  if (state.mode === 'camera') {
    if (cameraStream) drawCover(cameraVideo, 0, 0, W, H, state.mirror);
  } else if (state.mode === 'screen') {
    drawScreenSide(0, 0, W, H);
  } else if (state.mode === 'pip') {
    drawScreenSide(0, 0, W, H);
    if (cameraStream) drawPip();
  } else {
    const r = regions();
    drawScreenSide(r.screen.x, r.screen.y, r.screen.w, r.screen.h);
    if (cameraStream) drawCover(cameraVideo, r.camera.x, r.camera.y, r.camera.w, r.camera.h, state.mirror);
  }
  drawWatermark();
  requestAnimationFrame(drawFrame);
}
requestAnimationFrame(drawFrame);

function updateHint() {
  $('stageHint').classList.toggle('hidden', !!(screenStream || cameraStream || deckActive));
}

function updateCaption() {
  if (state.mode === 'camera') {
    $('layoutCaption').textContent = `${state.orientation} · camera only`;
    return;
  }
  if (state.mode === 'screen') {
    $('layoutCaption').textContent = `${state.orientation} · screen only`;
    return;
  }
  if (state.mode === 'pip') {
    $('layoutCaption').textContent = `${state.orientation} · picture-in-picture · drag the camera to reposition`;
    return;
  }
  const camPct = Math.round(state.camFrac * 100);
  const scrPct = 100 - camPct;
  let sides;
  if (state.orientation === '16:9') {
    sides = state.swap ? 'camera left · screen right' : 'screen left · camera right';
  } else {
    sides = state.swap ? 'camera top · screen bottom' : 'screen top · camera bottom';
  }
  $('layoutCaption').textContent = `${state.orientation} · screen ${scrPct}/${camPct} camera · ${sides}`;
}

// ---------- Screen source picker ----------
// Electron gets the rich in-app thumbnail picker (via window.vsl). A plain
// browser has no desktopCapturer bridge, so fall back to the native
// getDisplayMedia() screen chooser instead.
const IS_ELECTRON = !!(window.vsl && window.vsl.getSources);

async function openPicker() {
  if (!IS_ELECTRON) return chooseScreenBrowser();
  $('pickerModal').classList.remove('hidden');
  await loadSources();
}
function closePicker() { $('pickerModal').classList.add('hidden'); }

async function chooseScreenBrowser() {
  try {
    if (screenStream) screenStream.getTracks().forEach((t) => t.stop());
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: false });
    screenStream = stream;
    screenVideo.srcObject = stream;
    await screenVideo.play().catch(() => {});
    const track = stream.getVideoTracks()[0];
    const label = (track && track.label) || 'Shared screen';
    state.screenSourceName = label;
    $('screenLabel').textContent = label;
    $('screenLabel').classList.remove('muted');
    // Reflect the user stopping the share via the browser's own control.
    if (track) track.addEventListener('ended', () => {
      screenStream = null;
      screenVideo.srcObject = null;
      $('screenLabel').textContent = 'None selected';
      $('screenLabel').classList.add('muted');
      updateHint();
    });
    updateHint();
  } catch (err) {
    console.log('screen share cancelled/denied: ' + err);
  }
}

async function loadSources() {
  const grid = $('sourceGrid');
  grid.innerHTML = '<div class="muted picker-msg">Loading sources…</div>';
  try {
    const sources = await window.vsl.getSources();
    grid.innerHTML = '';
    sources.forEach((s) => {
      const card = document.createElement('div');
      card.className = 'source-card';
      const thumb = s.thumbnail || '';
      card.innerHTML = `
        <img src="${thumb}" alt="" />
        <div class="cap">
          ${s.appIcon ? `<img class="icon" src="${s.appIcon}" />` : ''}
          <span>${escapeHtml(s.name)}</span>
          <span class="badge">${s.isScreen ? 'Screen' : 'Window'}</span>
        </div>`;
      card.addEventListener('click', () => chooseScreen(s.id, s.name));
      grid.appendChild(card);
    });
    if (!sources.length) grid.innerHTML = '<div class="muted picker-msg">No sources found.</div>';
  } catch (err) {
    grid.innerHTML = `<div class="muted picker-msg">Error: ${escapeHtml(String(err))}</div>`;
  }
}

async function chooseScreen(sourceId, name) {
  try {
    if (screenStream) screenStream.getTracks().forEach((t) => t.stop());
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        mandatory: {
          chromeMediaSource: 'desktop',
          chromeMediaSourceId: sourceId,
          maxWidth: 1920,
          maxHeight: 1080,
          maxFrameRate: 30
        }
      }
    });
    screenStream = stream;
    screenVideo.srcObject = stream;
    await screenVideo.play().catch(() => {});
    state.screenSourceId = sourceId;
    state.screenSourceName = name;
    $('screenLabel').textContent = name;
    $('screenLabel').classList.remove('muted');
    updateHint();
    closePicker();
  } catch (err) {
    alert('Could not capture that source:\n' + err);
  }
}

// ---------- Camera & mic ----------
function showCamError(msg) {
  const el = $('camError');
  const retry = $('camRetry');
  if (!msg) { el.classList.add('hidden'); el.textContent = ''; retry.classList.add('hidden'); return; }
  el.textContent = msg;
  el.classList.remove('hidden');
  retry.classList.remove('hidden');
}

// Try progressively looser constraints. Crucially, NO hard resolution — that
// lets Windows' camera frame server share a device another app already opened
// (Zoom/Teams can keep running). A rigid width/height is what breaks sharing.
async function getCamStream(deviceId) {
  const sets = [
    { video: deviceId ? { deviceId: { exact: deviceId } } : true, audio: false },
    { video: deviceId ? { deviceId: { ideal: deviceId } } : true, audio: false },
    { video: true, audio: false }
  ];
  let lastErr;
  for (const c of sets) {
    try {
      return await navigator.mediaDevices.getUserMedia(c);
    } catch (e) {
      lastErr = e;
      if (e && e.name === 'NotAllowedError') break; // permission won't improve on retry
    }
  }
  throw lastErr;
}

async function startCamera(deviceId) {
  showCamError('');
  if (cameraStream) { cameraStream.getTracks().forEach((t) => t.stop()); cameraStream = null; }

  const MAX = 3;
  for (let attempt = 1; attempt <= MAX; attempt++) {
    try {
      cameraStream = await getCamStream(deviceId);
      cameraVideo.srcObject = cameraStream;
      await cameraVideo.play().catch(() => {});
      updateHint();
      return;
    } catch (err) {
      const name = err && err.name ? err.name : '';
      // Device momentarily busy (another app mid-handshake) — brief backoff, retry.
      if (name === 'NotReadableError' && attempt < MAX) {
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }
      let hint = 'Camera unavailable. Click Reconnect to try again.';
      if (name === 'NotFoundError' || name === 'OverconstrainedError') {
        hint = 'No camera detected. Plug one in, then click Reconnect.';
      } else if (name === 'NotAllowedError') {
        hint = 'Camera access is off. Turn it on in Windows Settings › Privacy & security › Camera (enable "Let desktop apps access your camera"), then click Reconnect.';
      } else if (name === 'NotReadableError') {
        hint = 'Another window has this camera locked. Close any leftover browser tab of this page, or the Windows Camera app / OBS, then click Reconnect. (Zoom or Teams can keep running.)';
      }
      showCamError(hint);
      console.error('camera error', err);
      return;
    }
  }
}

// ---------- Mic level meter (read-only tap; never affects the recording) ----------
let micAudioCtx = null, micAnalyser = null, micSourceNode = null, micMeterRAF = null;
function detachMicMeter() {
  if (micMeterRAF) { cancelAnimationFrame(micMeterRAF); micMeterRAF = null; }
  try { if (micSourceNode) micSourceNode.disconnect(); } catch (_) {}
  try { if (micAnalyser) micAnalyser.disconnect(); } catch (_) {}
  try { if (micAudioCtx) micAudioCtx.close(); } catch (_) {}
  micSourceNode = micAnalyser = micAudioCtx = null;
  const bar = $('micMeterBar'); if (bar) bar.style.width = '0%';
}
function attachMicMeter(stream) {
  detachMicMeter();
  if (!stream || !stream.getAudioTracks().length) return;
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    micAudioCtx = new Ctx();
    if (micAudioCtx.state === 'suspended') micAudioCtx.resume().catch(() => {});
    micSourceNode = micAudioCtx.createMediaStreamSource(stream);
    micAnalyser = micAudioCtx.createAnalyser();
    micAnalyser.fftSize = 512;
    micSourceNode.connect(micAnalyser); // analyser only — no output node, so no monitoring/feedback
    const buf = new Uint8Array(micAnalyser.fftSize);
    const bar = $('micMeterBar');
    const tick = () => {
      micAnalyser.getByteTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) { const v = (buf[i] - 128) / 128; sum += v * v; }
      const rms = Math.sqrt(sum / buf.length);
      const pct = Math.max(0, Math.min(100, Math.round(rms * 260)));
      if (bar) bar.style.width = pct + '%';
      micMeterRAF = requestAnimationFrame(tick);
    };
    tick();
  } catch (e) {
    console.error('mic meter', e);
  }
}

async function startMic(deviceId) {
  try {
    if (micStream) micStream.getTracks().forEach((t) => t.stop());
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: deviceId ? { exact: deviceId } : undefined,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true
      },
      video: false
    });
    attachMicMeter(micStream);
  } catch (err) {
    console.error('mic error', err);
    detachMicMeter();
  }
}

async function populateDevices() {
  // Prompt for permission first so device labels are available.
  try {
    const tmp = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
    tmp.getTracks().forEach((t) => t.stop());
  } catch (e) { /* user may deny; selects will show generic labels */ }

  const devices = await navigator.mediaDevices.enumerateDevices();
  const cams = devices.filter((d) => d.kind === 'videoinput');
  const mics = devices.filter((d) => d.kind === 'audioinput');

  const camSel = $('camSelect');
  const micSel = $('micSelect');
  camSel.innerHTML = '';
  micSel.innerHTML = '';
  cams.forEach((d, i) => camSel.add(new Option(d.label || `Camera ${i + 1}`, d.deviceId)));
  mics.forEach((d, i) => micSel.add(new Option(d.label || `Microphone ${i + 1}`, d.deviceId)));

  if (cams.length) await startCamera(cams[0].deviceId);
  if (mics.length) await startMic(mics[0].deviceId);
}

// ---------- Teleprompter ----------
const prompter = {
  playing: false,
  speed: 12,      // px/sec — comfortable reading pace (slider 3–45)
  pos: 0,
  last: 0,
  mirror: false   // horizontal flip for glass / beam-splitter teleprompter rigs
};
// Compose the prompter transform in ONE place so the scroll offset (translateY)
// and the mirror flip (scaleX) never clobber each other through inline style.
function applyPrompterTransform() {
  $('prompterInner').style.transform =
    `${prompter.mirror ? 'scaleX(-1) ' : ''}translateY(${-prompter.pos}px)`;
}
function prompterLoop(ts) {
  if (prompter.playing) {
    if (!prompter.last) prompter.last = ts;
    const dt = (ts - prompter.last) / 1000;
    prompter.last = ts;
    prompter.pos += prompter.speed * dt;
    const inner = $('prompterInner');
    applyPrompterTransform();
    checkCues(); // fire any show-control cues that just crossed the read line
    // Stop at end.
    const overflow = inner.scrollHeight - $('prompter').clientHeight * 0.42;
    if (prompter.pos > overflow) togglePrompter(false);
  } else {
    prompter.last = 0;
  }
  requestAnimationFrame(prompterLoop);
}
requestAnimationFrame(prompterLoop);

function togglePrompter(play) {
  prompter.playing = play;
  $('promptPlay').textContent = play ? '❚❚ Pause' : '▶ Start scroll';
}
function resetPrompter() {
  prompter.pos = 0;
  prompter.last = 0;
  applyPrompterTransform();
  togglePrompter(false);
  // Re-arm all show-control cues and rewind the deck for the next take.
  cueEls.forEach((c) => c.classList.remove('fired'));
  pendingMode = null;
  clearTimeout(pendingModeTimer);
  if (pptMode && window.vsl) window.vsl.pptGoto(1);
  else sendDeckCommand({ action: 'goto', n: 1 });
}

// ---------- Recording ----------
function pickMimeType() {
  // Record to WebM — the most robust MediaRecorder container. We transcode to a
  // constant-frame-rate H.264 + AAC .mp4 on save (main.js `conform`), so the raw
  // MediaRecorder mp4 muxing (which writes Opus-in-MP4 that Premiere can't read)
  // is avoided entirely. The saved file is always .mp4 regardless of this pick.
  const candidates = [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
    'video/mp4'
  ];
  for (const c of candidates) {
    if (window.MediaRecorder && MediaRecorder.isTypeSupported(c)) return c;
  }
  return 'video/webm';
}

async function startRecording() {
  if (state.recording) return;
  if (state.mode === 'camera' && !cameraStream) {
    alert('Camera only mode: connect a camera before recording.');
    return;
  }
  if (state.mode === 'screen' && !screenStream && !deckActive) {
    alert('Screen only mode: choose a screen source or slide deck before recording.');
    return;
  }
  if (state.mode === 'split' && !screenStream && !cameraStream && !deckActive) {
    alert('Add a screen source, slide deck, and/or camera before recording.');
    return;
  }
  if (state.mode === 'pip' && !cameraStream && !screenStream && !deckActive) {
    alert('Picture-in-picture: add a camera and a screen or slide deck.');
    return;
  }
  await runCountdown(state.countdown);

  const canvasStream = canvas.captureStream(30);
  const tracks = [canvasStream.getVideoTracks()[0]];
  if (micStream && micStream.getAudioTracks()[0]) tracks.push(micStream.getAudioTracks()[0]);
  const mixed = new MediaStream(tracks);

  const mimeType = pickMimeType();
  recordedChunks = [];
  try {
    mediaRecorder = new MediaRecorder(mixed, { mimeType, videoBitsPerSecond: 8_000_000 });
  } catch (e) {
    mediaRecorder = new MediaRecorder(mixed);
  }
  mediaRecorder.ondataavailable = (e) => { if (e.data && e.data.size) recordedChunks.push(e.data); };
  mediaRecorder.onstop = onRecordingStopped;
  mediaRecorder.start(100);

  state.recording = true;
  recStartTs = Date.now();
  $('recordBtn').classList.add('hidden');
  $('stopBtn').classList.remove('hidden');
  $('recStatus').classList.remove('hidden');
  recTimer = setInterval(updateRecTime, 250);

  // Auto-start the teleprompter scroll on record if there is a script.
  if ($('scriptText').value.trim() && $('promptShow').checked) {
    resetPrompter();
    togglePrompter(true);
  }
}

function stopRecording() {
  if (!state.recording || !mediaRecorder) return;
  mediaRecorder.stop();
  state.recording = false;
  clearInterval(recTimer);
  $('recordBtn').classList.remove('hidden');
  $('stopBtn').classList.add('hidden');
  $('recStatus').classList.add('hidden');
  togglePrompter(false);
}

function onRecordingStopped() {
  const mimeType = mediaRecorder.mimeType || 'video/webm';
  const blob = new Blob(recordedChunks, { type: mimeType });
  const ext = mimeType.includes('mp4') ? 'mp4' : 'webm';
  state.takeCounter += 1;
  addTake({ blob, ext, number: state.takeCounter, duration: (Date.now() - recStartTs) });
}

function updateRecTime() {
  const s = Math.floor((Date.now() - recStartTs) / 1000);
  const mm = String(Math.floor(s / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  $('recTime').textContent = `${mm}:${ss}`;
}

function runCountdown(seconds) {
  return new Promise((resolve) => {
    if (!seconds || seconds <= 0) return resolve();
    const el = $('countdown');
    const num = $('countNum');
    let n = seconds;
    el.classList.remove('hidden');
    num.textContent = n;
    const iv = setInterval(() => {
      n -= 1;
      if (n <= 0) {
        clearInterval(iv);
        el.classList.add('hidden');
        resolve();
      } else {
        num.textContent = n;
      }
    }, 1000);
  });
}

// ---------- Takes ----------
const takes = [];
function fmtDur(ms) {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
// The close guard in the main process asks for this before letting the window close.
window.__unsavedTakeCount = () => takes.filter((t) => !t.saved).length;

function addTake(take) {
  take.url = URL.createObjectURL(take.blob);
  take.saved = false;
  takes.push(take);
  $('takesEmpty').classList.add('hidden');
  // jump to takes tab
  switchTab('takes');

  const item = document.createElement('div');
  item.className = 'take';
  const sizeMB = (take.blob.size / (1024 * 1024)).toFixed(1);
  item.innerHTML = `
    <video src="${take.url}" controls preload="metadata"></video>
    <div class="take-meta">
      <div>
        <div class="name">Take ${take.number}</div>
        <div class="muted">${fmtDur(take.duration)} · ${sizeMB} MB · ${take.ext.toUpperCase()}</div>
      </div>
      <div class="take-actions">
        <button class="btn save">Save</button>
        <button class="btn btn-ghost del">Delete</button>
      </div>
    </div>`;
  item.querySelector('.save').addEventListener('click', async () => {
    const btn = item.querySelector('.save');
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Converting…';
    const res = await saveTake(take);
    btn.disabled = false;
    if (take.saved) {
      btn.textContent = 'Saved ✓';
      if (res && res.filePath) btn.title = res.filePath; // hover shows where it saved
    } else if (res && res.error) {
      btn.textContent = 'Retry save';
      alert('Could not make the edit-ready MP4.\n\n' + res.error +
        (res.rawSaved ? `\n\nYour raw recording was preserved at:\n${res.rawSaved}` : ''));
    } else {
      btn.textContent = label; // cancelled the save dialog
    }
  });
  item.querySelector('.del').addEventListener('click', () => {
    URL.revokeObjectURL(take.url);
    item.remove();
    const i = takes.indexOf(take);
    if (i >= 0) takes.splice(i, 1);
    if (!takes.length) $('takesEmpty').classList.remove('hidden');
  });
  $('takesList').prepend(item);
}

async function saveTake(take) {
  const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
  const defaultName = `VSL-take-${take.number}-${stamp}.${take.ext}`;
  if (IS_ELECTRON && window.vsl.saveVideo) {
    const buffer = await take.blob.arrayBuffer();
    // main.js conforms this to an edit-ready CFR H.264 + AAC .mp4 before it lands.
    const res = await window.vsl.saveVideo({ buffer, defaultName, ext: take.ext, saveDir: currentSaveDir() });
    if (res && res.saved) {
      take.saved = true;
      console.log('saved to', res.filePath);
    }
    return res;
  } else {
    // Browser fallback: trigger a normal download (no conform available).
    const a = document.createElement('a');
    a.href = take.url;
    a.download = defaultName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    take.saved = true;
    return { saved: true };
  }
}

// ---------- UI wiring ----------
function switchTab(name) {
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
  document.querySelectorAll('.tabpage').forEach((p) => p.classList.toggle('active', p.dataset.page === name));
}
document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => switchTab(t.dataset.tab)));

// Setup
$('pickScreenBtn').addEventListener('click', openPicker);
$('refreshSources').addEventListener('click', loadSources);
$('closePicker').addEventListener('click', closePicker);
$('pickerModal').addEventListener('click', (e) => { if (e.target.id === 'pickerModal') closePicker(); });
$('camSelect').addEventListener('change', (e) => startCamera(e.target.value));
$('camRetry').addEventListener('click', () => startCamera($('camSelect').value || undefined));

// Slide deck
$('deckBtn').addEventListener('click', async () => {
  if (!ENT.slideDeck) { alert('Slide decks are a Talking Heads VSL Studio Pro feature.\n\nUpgrade to Pro to load and auto-drive slide decks from your script.'); return; }
  if (!window.vsl || !window.vsl.deckOpen) { alert('Slide decks require the desktop app.'); return; }
  // Open the deck already sized to the pane it'll appear in, so it fits on its
  // first paint instead of re-fitting on screen.
  const openSize = deckTargetSize(state.mode === 'camera' ? 'split' : state.mode);
  const res = await window.vsl.deckOpen(openSize);
  if (!res || !res.ok) { if (res && res.error) alert('Could not load that deck:\n' + res.error); return; }
  deckActive = true;
  deckReady = false; // first frame arrives momentarily
  deckSize = openSize;
  markDeckResize(); // the deck is fitting to openSize now — let it settle before reveal
  $('deckLabel').textContent = res.name + ' — showing on the screen side';
  $('deckLabel').classList.remove('muted');
  $('deckControls').classList.remove('hidden');
  $('deckFitRow').classList.remove('hidden');
  updateHint();
});
$('deckClear').addEventListener('click', async () => {
  if (window.vsl && window.vsl.deckClose) await window.vsl.deckClose();
  deckActive = false;
  deckReady = false;
  deckSize = { width: 0, height: 0 };
  $('deckLabel').textContent = 'None — screen source shows instead';
  $('deckLabel').classList.add('muted');
  $('deckControls').classList.add('hidden');
  $('deckFitRow').classList.add('hidden');
  updateHint();
});
$('deckPrev').addEventListener('click', () => sendDeckCommand({ action: 'back' }));
$('deckNext').addEventListener('click', () => sendDeckCommand({ action: 'fwd' }));
$('deckFit').addEventListener('change', (e) => {
  state.deckFit = e.target.checked ? 'fit' : 'fill';
  // Re-shape the deck to the new policy and force a fresh paint.
  if (resizeDeckTo(state.mode) && window.vsl && window.vsl.deckRefresh) {
    setTimeout(() => window.vsl.deckRefresh(), 180);
  } else if (window.vsl && window.vsl.deckRefresh) {
    window.vsl.deckRefresh();
  }
});

// PowerPoint control (Pro): the script cues drive a running external slideshow.
function pptStatusMsg(res, okMsg) {
  const el = $('pptStatus');
  if (!res) return;
  if (res.ok) el.textContent = okMsg || 'Connected to PowerPoint ✓';
  else if (res.error === 'NO_SHOW') el.textContent = 'No PowerPoint slideshow found — start your slideshow in a window first, then try again.';
  else el.textContent = 'Could not reach PowerPoint: ' + (res.error || 'unknown');
  el.classList.remove('muted');
}
$('pptMode').addEventListener('change', (e) => {
  if (!ENT.pptControl) return;
  pptMode = e.target.checked;
  const c = document.getElementById('pptControls');
  if (c) c.classList.toggle('hidden', !pptMode); // reveal Back/Next/Test only when enabled
});
$('pptNextBtn').addEventListener('click', async () => { if (ENT.pptControl && window.vsl) pptStatusMsg(await window.vsl.pptNext(), 'Advanced ✓'); });
$('pptPrevBtn').addEventListener('click', async () => { if (ENT.pptControl && window.vsl) pptStatusMsg(await window.vsl.pptPrev(), 'Went back ✓'); });
$('pptTestBtn').addEventListener('click', async () => { if (ENT.pptControl && window.vsl) pptStatusMsg(await window.vsl.pptCheck(), 'Connected to PowerPoint ✓ — your cues will drive it.'); });
$('micSelect').addEventListener('change', (e) => startMic(e.target.value));
$('mirrorCam').addEventListener('change', (e) => { state.mirror = e.target.checked; });
$('countdownSelect').addEventListener('change', (e) => { state.countdown = parseInt(e.target.value, 10); });

// Save location — a default folder saves straight there (no dialog); empty = ask each time.
function currentSaveDir() { try { return localStorage.getItem('vsl.saveDir') || null; } catch (_) { return null; } }
function renderSaveDir() {
  const dir = currentSaveDir();
  $('saveFolderLabel').textContent = dir || 'Ask each time';
  $('saveFolderLabel').classList.toggle('muted', !dir);
  $('saveFolderLabel').title = dir || '';
  $('saveFolderClear').classList.toggle('hidden', !dir);
}
$('saveFolderBtn').addEventListener('click', async () => {
  if (!window.vsl || !window.vsl.chooseSaveFolder) return;
  const res = await window.vsl.chooseSaveFolder();
  if (res && res.folder) { try { localStorage.setItem('vsl.saveDir', res.folder); } catch (_) {} renderSaveDir(); }
});
$('saveFolderClear').addEventListener('click', () => { try { localStorage.removeItem('vsl.saveDir'); } catch (_) {} renderSaveDir(); });
renderSaveDir();

// Watermark (Pro control; Basic's Talking Heads mark is locked on and this UI is hidden).
function showLogoChosen(has) {
  $('logoLabel').textContent = has
    ? 'Your logo is set — it appears when the watermark is on.'
    : 'No logo uploaded — the Talking Heads mark is used when the watermark is on.';
  $('logoLabel').classList.toggle('muted', !has);
  $('logoClear').classList.toggle('hidden', !has);
}
$('watermarkOn').checked = state.watermarkOn;
$('watermarkOn').addEventListener('change', (e) => {
  if (!ENT.watermarkCtl) return;
  state.watermarkOn = e.target.checked;
  try { localStorage.setItem('vsl.watermarkOn', state.watermarkOn ? '1' : '0'); } catch (_) {}
});
if (ENT.watermarkCtl) {
  try { const saved = localStorage.getItem('vsl.logo'); if (saved) { customLogoImg.src = saved; showLogoChosen(true); } } catch (_) {}
}
$('logoUpload').addEventListener('change', (e) => {
  if (!ENT.watermarkCtl) return;
  const f = e.target.files && e.target.files[0];
  if (!f) return;
  const reader = new FileReader();
  reader.onload = () => { setCustomLogo(reader.result); showLogoChosen(true); };
  reader.readAsDataURL(f);
});
$('logoClear').addEventListener('click', () => {
  setCustomLogo(null);
  $('logoUpload').value = '';
  showLogoChosen(false);
});

// ---------- Activation (Phase 0 stub) ----------
// Backend-agnostic scaffold. Phase 1 replaces activateKey() with a real Keygen
// activation (machine binding + signed entitlement cache) and makes first-run
// blocking for unlicensed installs. For now it's NON-blocking (tier defaults to Pro),
// so beta users are never locked out.
function getLicense() {
  try { return JSON.parse(localStorage.getItem('vsl.license') || 'null'); } catch (_) { return null; }
}
function saveLicense(rec) {
  try { localStorage.setItem('vsl.license', JSON.stringify(rec)); } catch (_) {}
}
function openActivation() {
  $('activationTier').textContent = IS_PRO ? 'Pro' : 'Basic';
  const lic = getLicense();
  if (lic && lic.key) $('licenseKey').value = lic.key;
  $('activationMsg').textContent = '';
  $('activationModal').classList.remove('hidden');
}
function closeActivation() { $('activationModal').classList.add('hidden'); }
function activateKey() {
  const key = ($('licenseKey').value || '').trim();
  if (!key) { $('activationMsg').textContent = 'Enter your license key.'; $('activationMsg').classList.remove('muted'); return; }
  // Phase 0: just remember it. Phase 1 validates against Keygen + binds this machine.
  saveLicense({ key, tier: TIER, activatedAt: Date.now() });
  $('activationMsg').textContent = 'Saved — you\'re all set. (Full activation lands in the next update.)';
  $('activationMsg').classList.remove('muted');
}
$('licenseBtn').addEventListener('click', openActivation);
$('closeActivation').addEventListener('click', closeActivation);
$('skipActivation').addEventListener('click', closeActivation);
$('activateBtn').addEventListener('click', activateKey);
$('activationModal').addEventListener('click', (e) => { if (e.target.id === 'activationModal') closeActivation(); });
// Help
$('helpBtn').addEventListener('click', () => $('helpModal').classList.remove('hidden'));
$('closeHelp').addEventListener('click', () => $('helpModal').classList.add('hidden'));
$('helpModal').addEventListener('click', (e) => { if (e.target.id === 'helpModal') $('helpModal').classList.add('hidden'); });
// No first-run auto-popup — the activation screen opens only from the 🔑 License
// button. Phase 1 will make it blocking for unlicensed installs.

// Layout — mode (split / camera only / screen only). Shared by the Layout tab
// buttons AND the teleprompter show-control cues, so both stay in sync.
function setMode(mode) {
  if (!['split', 'camera', 'screen', 'pip'].includes(mode)) return;
  if (!ENT.layoutModes && mode !== 'split') return; // Basic: locked to split screen
  // An explicit switch supersedes any deferred cue-driven switch still queued.
  pendingMode = null;
  clearTimeout(pendingModeTimer);
  state.mode = mode;
  document.querySelectorAll('.seg-btn[data-mode]').forEach((x) => x.classList.toggle('active', x.dataset.mode === mode));
  $('splitOnly').classList.toggle('hidden', mode !== 'split');
  $('pipOnly').classList.toggle('hidden', mode !== 'pip');
  if (mode !== 'pip') canvas.style.cursor = 'default';
  updateCaption();
  syncDeckSize();
  // Any reveal of the deck demands a fresh paint — heals a stale frame pipe fast.
  if (deckActive && mode !== 'camera' && window.vsl && window.vsl.deckRefresh) {
    window.vsl.deckRefresh();
  }
}
document.querySelectorAll('.seg-btn[data-mode]').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));

// Layout — orientation (16:9 / 9:16)
document.querySelectorAll('.seg-btn[data-orient]').forEach((b) => b.addEventListener('click', () => {
  document.querySelectorAll('.seg-btn[data-orient]').forEach((x) => x.classList.remove('active'));
  b.classList.add('active');
  state.orientation = b.dataset.orient;
  applyCanvasSize();
  updateCaption();
  syncDeckSize();
}));
$('ratio').addEventListener('input', (e) => {
  if (!ENT.swapAndRatio) return; // Basic: split ratio is fixed
  state.camFrac = parseInt(e.target.value, 10) / 100;
  $('ratioLabel').textContent = `Camera size — ${e.target.value}%`;
  updateCaption();
  syncDeckSize();
});
// Shared by the Layout checkbox AND the [SWAP]/[CAM LEFT|RIGHT|TOP|BOTTOM] cues.
function setSwap(v) {
  if (!ENT.swapAndRatio) return; // Basic: fixed 50/50, no side swap
  state.swap = !!v;
  $('swapSides').checked = state.swap;
  updateCaption();
}

// Set the split ratio (camera size %). Shared by the slider AND the [SPLIT n] cue.
function setSplitRatio(pct) {
  if (!ENT.swapAndRatio) return; // Basic: ratio is fixed
  pct = Math.max(20, Math.min(80, Math.round(pct)));
  state.camFrac = pct / 100;
  const r = $('ratio'); if (r) r.value = pct;
  const rl = $('ratioLabel'); if (rl) rl.textContent = `Camera size — ${pct}%`;
  updateCaption();
  syncDeckSize();
}
$('swapSides').addEventListener('change', (e) => setSwap(e.target.checked));
$('pipSize').addEventListener('input', (e) => {
  state.pip.w = parseInt(e.target.value, 10) / 100;
  $('pipSizeLabel').textContent = `Camera bubble size — ${e.target.value}%`;
  savePip();
});
$('pipSize').value = Math.round(state.pip.w * 100);
$('pipSizeLabel').textContent = `Camera bubble size — ${Math.round(state.pip.w * 100)}%`;
$('bgColor').addEventListener('input', (e) => { state.bg = e.target.value; });

// Teleprompter
function updatePrompterVisibility() {
  const show = $('promptShow').checked && $('scriptText').value.trim().length > 0;
  $('prompter').classList.toggle('hidden', !show);
  document.querySelector('.stage-wrap').classList.toggle('prompter-on', show);
}

// ---------- Show-control cues ----------
// [NEXT] / [SLIDE n] drive the slide deck; [SPLIT] / [CAM] / [SCREEN] switch the
// layout live. Cues render as chips and fire once as they cross the read line.
let cueEls = [];

function renderScript() {
  const esc = escapeHtml($('scriptText').value);
  const html = esc.replace(/\[\s*(NEXT|SLIDE\s*\d+|SPLIT(?:\s*\d+)?|CAM(?:ERA)?\s+(?:LEFT|RIGHT|TOP|BOTTOM)|CAM(?:ERA)?|SCREEN|SWAP)\s*\]/gi, (_m, inner) => {
    const jump = inner.match(/^SLIDE\s*(\d+)$/i);
    if (jump) return `<span class="cue" data-goto="${jump[1]}">▶ ${jump[1]}</span>`;
    if (/^NEXT$/i.test(inner)) return `<span class="cue" data-next="1">▶</span>`;
    if (/^SWAP$/i.test(inner)) return `<span class="cue" data-swap="toggle">⇄ SWAP</span>`;
    const side = inner.match(/^CAM(?:ERA)?\s+(LEFT|RIGHT|TOP|BOTTOM)$/i);
    if (side) {
      // LEFT/TOP = camera first; RIGHT/BOTTOM = camera second (aliases across orientations).
      const first = /^(LEFT|TOP)$/i.test(side[1]);
      const arrow = { LEFT: '◀', RIGHT: '▶', TOP: '▲', BOTTOM: '▼' }[side[1].toUpperCase()];
      return `<span class="cue" data-swap="${first ? 'first' : 'second'}">CAM ${arrow}</span>`;
    }
    const splitm = inner.match(/^SPLIT(?:\s*(\d+))?$/i);
    if (splitm) {
      // [SPLIT] = even split · [SPLIT n] = camera at n% (clamped 20–80).
      if (splitm[1]) {
        const pct = Math.max(20, Math.min(80, parseInt(splitm[1], 10)));
        return `<span class="cue" data-mode="split" data-ratio="${pct}">SPLIT ${pct}</span>`;
      }
      return `<span class="cue" data-mode="split" data-ratio="50">SPLIT</span>`;
    }
    if (/^CAM/i.test(inner)) return `<span class="cue" data-mode="camera">CAM</span>`;
    return `<span class="cue" data-mode="screen">SCREEN</span>`;
  });
  $('prompterInner').innerHTML = html;
  if (!ENT.cues) {
    // Basic: cues don't fire. Show them struck-through so the user sees the tokens
    // exist but need Pro — and never collect them, so checkCues has nothing to run.
    document.querySelectorAll('#prompterInner .cue').forEach((c) => {
      c.classList.remove('cue');
      c.classList.add('cue-locked');
    });
    cueEls = [];
    return;
  }
  cueEls = Array.from(document.querySelectorAll('#prompterInner .cue'));
  // Editing mid-scroll: silently mark cues already above the read line as fired
  // so resuming doesn't replay a burst of stale slide/layout changes.
  if (prompter.pos > 0) {
    const readY = $('prompter').clientHeight * 0.42;
    cueEls.forEach((c) => { if (c.offsetTop - prompter.pos <= readY) c.classList.add('fired'); });
  }
}

// When a slide cue and a layout cue fire together (e.g. "[SPLIT] [SLIDE 20]"),
// the layout change is instant but the new slide frame takes an IPC round trip.
// Revealing the deck immediately would flash the OLD slide, so we hold the
// layout switch until the fresh frame arrives (or 450ms as a safety net).
let pendingMode = null;
let pendingModeTimer = null;

function applyPendingMode() {
  if (!pendingMode) return;
  const m = pendingMode;
  pendingMode = null;
  clearTimeout(pendingModeTimer);
  pendingModeTimer = null;
  setMode(m);
}

function checkCues() {
  if (!ENT.cues) return; // Basic: teleprompter cues are inert
  if (!cueEls.length) return;
  const readY = $('prompter').clientHeight * 0.42;
  const batch = [];
  for (const c of cueEls) {
    if (c.classList.contains('fired')) continue;
    if (c.offsetTop - prompter.pos <= readY) {
      c.classList.add('fired');
      batch.push(c);
    }
  }
  if (!batch.length) return;

  // Deck cues first — the slide must already be correct before any reveal.
  for (const c of batch) {
    if (!c.dataset.goto && !c.dataset.next) continue;
    if (pptMode && window.vsl) {
      // Drive the external PowerPoint slideshow instead of the HTML deck.
      if (c.dataset.goto) window.vsl.pptGoto(parseInt(c.dataset.goto, 10));
      else window.vsl.pptNext();
    } else if (c.dataset.goto) {
      sendDeckCommand({ action: 'goto', n: parseInt(c.dataset.goto, 10) });
    } else {
      sendDeckCommand({ action: 'fwd' });
    }
  }

  // Side swaps are instant — same panes, new positions; no frame dependency.
  for (const c of batch) {
    if (!c.dataset.swap) continue;
    if (c.dataset.swap === 'toggle') setSwap(!state.swap);
    else setSwap(c.dataset.swap === 'first');
  }

  // Then layout cues. Before revealing the deck, pre-size it to the pane it's
  // about to fill and hold the switch until it has produced a correctly-sized,
  // settled frame — so it's never seen resizing or on the wrong slide.
  for (const c of batch) {
    if (!c.dataset.mode) continue;
    const m = c.dataset.mode;
    if (c.dataset.ratio) setSplitRatio(parseInt(c.dataset.ratio, 10)); // [SPLIT n] sets the split % first
    const revealsDeck = deckActive && (m === 'split' || m === 'screen');
    if (!revealsDeck) { setMode(m); continue; }

    const resized = resizeDeckTo(m);          // shape the deck to the target pane first
    if (resized) deckCmdSeq++;                 // a fresh, correctly-sized frame is now owed
    const owesFrame = resized || (deckFrameSeq !== deckCmdSeq);
    if (owesFrame) {
      pendingMode = m;
      clearTimeout(pendingModeTimer);
      pendingModeTimer = setTimeout(applyPendingMode, 500); // hard safety cap
      if (window.vsl && window.vsl.deckRefresh) window.vsl.deckRefresh();
    } else {
      setMode(m);
    }
  }
}

$('scriptText').addEventListener('input', () => {
  renderScript();
  updatePrompterVisibility();
});
$('promptPlay').addEventListener('click', () => togglePrompter(!prompter.playing));
$('promptReset').addEventListener('click', resetPrompter);
$('promptSpeed').addEventListener('input', (e) => {
  prompter.speed = parseInt(e.target.value, 10);
  $('speedLabel').textContent = `Scroll speed — ${e.target.value}`;
});
$('promptFont').addEventListener('input', (e) => {
  $('prompterInner').style.fontSize = e.target.value + 'px';
  $('fontLabel').textContent = `Font size — ${e.target.value}px`;
});

// Teleprompter size (Pro): width + depth via CSS vars, persisted. The video's
// vertical reservation follows the depth so the prompter and video never overlap.
// Read-line + cue timing use clientHeight live, so they auto-adapt to any size.
function setPromptWidth(px) {
  document.documentElement.style.setProperty('--prompter-w', px + 'px');
  $('promptWidth').value = px;
  $('promptWidthLabel').textContent = `Width — ${px} px`;
}
function setPromptDepth(px) {
  document.documentElement.style.setProperty('--prompter-h', px + 'px');
  document.documentElement.style.setProperty('--prompter-reserve', (px + 40) + 'px');
  $('promptDepth').value = px;
  $('promptDepthLabel').textContent = `Depth — ${px} px`;
}
$('promptWidth').addEventListener('input', (e) => {
  if (!ENT.promptSize) return;
  const v = parseInt(e.target.value, 10);
  setPromptWidth(v);
  try { localStorage.setItem('vsl.promptW', String(v)); } catch (_) {}
});
$('promptDepth').addEventListener('input', (e) => {
  if (!ENT.promptSize) return;
  const v = parseInt(e.target.value, 10);
  setPromptDepth(v);
  try { localStorage.setItem('vsl.promptH', String(v)); } catch (_) {}
});
$('promptSizeReset').addEventListener('click', () => {
  document.documentElement.style.removeProperty('--prompter-w');
  document.documentElement.style.removeProperty('--prompter-h');
  document.documentElement.style.removeProperty('--prompter-reserve');
  $('promptWidth').value = 600; $('promptWidthLabel').textContent = 'Width — 600 px';
  $('promptDepth').value = 200; $('promptDepthLabel').textContent = 'Depth — 200 px';
  try { localStorage.removeItem('vsl.promptW'); localStorage.removeItem('vsl.promptH'); } catch (_) {}
});
if (ENT.promptSize) {
  try {
    const w = localStorage.getItem('vsl.promptW'); if (w) setPromptWidth(parseInt(w, 10));
    const h = localStorage.getItem('vsl.promptH'); if (h) setPromptDepth(parseInt(h, 10));
  } catch (_) {}
}
$('promptShow').addEventListener('change', updatePrompterVisibility);
$('promptMirror').addEventListener('change', (e) => { prompter.mirror = e.target.checked; applyPrompterTransform(); });

// Record
$('recordBtn').addEventListener('click', startRecording);
$('stopBtn').addEventListener('click', stopRecording);

// ---------- Utils ----------
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------- Init ----------
window.addEventListener('error', (e) => console.log(`WINDOW ERROR: ${e.message} @ ${e.filename}:${e.lineno}`));
if (window.vsl && window.vsl.getVersion) {
  window.vsl.getVersion().then((v) => { const el = $('appVersion'); if (el) el.textContent = `· v${v}`; }).catch(() => {});
}
updateCaption();
populateDevices();
console.log(`renderer init OK — orientation=${state.orientation}, canvas=${canvas.width}x${canvas.height}`);
