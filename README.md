# Sketchpad — our own live shared canvas

A multi-device whiteboard that is 100% ours: no frameworks, no build step, no
licenses, no watermarks. One shared canvas, live-synced across every device.
Draw (Apple Pencil pressure + palm rejection), paste images and text, add
photos from the camera roll, move/scale/edit everything — from iPad, iPhone,
or any browser. The agent can look at the live canvas any time.

## Run

```bash
npm start          # port 4747, only dependency is `ws`
```

Open `http://<Mac LAN IP>:4747` on any device on the same WiFi (the server
prints the URLs on startup). On iPad/iPhone: Safari → Share →
**Add to Home Screen** for a full-screen app.

## Features

- **Tools:** select (drag empty space to pan), pan, draw, eraser, text.
  Keyboard: V P D E T, Cmd+Z / Shift+Cmd+Z, Delete, Cmd+D.
- **Images:** photo button (camera roll picker — JPEG/PNG forced so iOS
  transcodes HEIC automatically, 60MB cap), paste, or drag-drop.
- **Text:** text tool tap to add, double-tap a text with select to edit,
  paste plain text to drop it on the canvas.
- **UI:** dark floating panels, all draggable by their grip dots. The style
  panel resizes from its corner knob (fat grid ⇄ skinny column). The bottom
  bar has zoom, undo/redo, photo, duplicate, delete, clear, and a
  **left/right-handed toggle** that mirrors the layout. Layout prefs persist
  per device (localStorage).
- **Navigation:** two-finger pan/pinch on touch, wheel pans / ctrl+wheel
  zooms on desktop, zoom-to-fit in the bottom bar.
- **Sync:** op-based websocket protocol (`/ws`), strokes stream live while
  drawing, auto-reconnect with backoff and an offline outbox. Server persists
  to `data/canvas.json` (1s debounce + 30s interval + on shutdown); uploads
  live in `data/uploads/`.

## How agents look at the canvas

Open `http://localhost:4747` in the IDE browser, run `window.sk.zoomToFit()`,
and take a screenshot. `window.sk` also exposes `shapes`, `camera`,
`setTool`, `putShape`, `delShape`. Shape data is readable server-side from
`data/canvas.json`.

## Shape model

```
stroke: { id, type, z, color, pts: [[x, y, width], ...] }   // world coords
image:  { id, type, z, x, y, w, h, src }                    // src -> /uploads/
text:   { id, type, z, x, y, size, color, text }
```

Sync protocol: client⇄server `{t:'ops', ops:[{op:'put', shape}|{op:'del', id}]}`,
server sends `{t:'init', shapes}` on connect and `{t:'presence', online}` on
join/leave. Last-writer-wins per shape.

## History

- v1: snapshot-button sketchpad (git history)
- v2: tldraw-based live canvas (git history) — dropped for license reasons
- v3: fully custom engine (current)
