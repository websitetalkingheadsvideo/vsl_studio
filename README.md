# VSL Studio

Talking Heads — split-screen **Video Sales Letter** recorder (Electron).

Screen/window (or HTML deck / PowerPoint) + webcam, built-in teleprompter, takes, export to edit-ready **MP4** (H.264/AAC via bundled ffmpeg).

## Status

Alpha/beta source restored from **v1.0.0-beta.20** packaged app. Installer in this folder may be older (beta.1); latest tester builds live under Dropbox `VSL Studio Beta/`.

## Dev

```bash
npm install
npm start
```

Requires Windows 10/11 (64-bit). PPT remote control needs PowerPoint running a slideshow.

## Layout

| Path | Role |
|------|------|
| `main.js` / `preload.js` / `renderer.js` | App |
| `START HERE - Read Me First.txt` | What it is + how to use |
| `.cursor/rules/` | Cursor project rules |

## Tiers

- **Basic** — 50/50 split, Talking Heads watermark on
- **Pro** — PiP & full layouts, HTML deck, script cues, PPT control, watermark options

Dev preview Basic: in DevTools `localStorage.setItem('vsl.tier','basic')` then reload.

## Feedback

Beta bugs → jed@websitetalkingheads.com
