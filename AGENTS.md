# AGENTS.md — VSL Studio

## What this is

**Talking Heads — VSL Studio** (`talkingheads-vsl-studio`): Electron app for split-screen VSL recording (screen/window + webcam), teleprompter, takes, one-click edit-ready MP4 export.

Current restored source matches **1.0.0-beta.20** (from installed `app.asar`). Folder also has an older `VSL Studio Setup 1.0.0-beta.1.exe`.

## Source map

| Path | Purpose |
|------|---------|
| `main.js` | Electron main: capture sources, deck, save/ffmpeg, PPT COM |
| `preload.js` | `window.vsl` IPC bridge |
| `renderer.js` | UI + recording pipeline |
| `index.html` / `styles.css` | Shell |
| `START HERE - Read Me First.txt` | Beta purpose + how to use |
| `tmp/` | Scratch / plans / extracted artifacts |

## Run

```bash
npm install
npm start
```

Windows 10/11 x64. GPU quirks: `VSL_SOFTWARE=1`. Debug: `VSL_DEBUG=1`.

## Working agreements

1. Stay vanilla Electron JS unless asked otherwise.
2. Preserve Basic vs Pro gating (`ENT` / `IS_PRO`).
3. Never drop takes on save failure (keep RAW).
4. Plans in `tmp/`. No commits unless asked.
