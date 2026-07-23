# Sketchpad

Draw on the iPad, snapshot into the workspace, and any Cursor agent can read the sketch.

## Run

```bash
node server.js
```

Zero dependencies (Node stdlib only). The server prints two URLs on startup:

- `http://localhost:4747` — on the Mac
- `http://<LAN IP>:4747` — open this in Safari on the iPad (same WiFi)

Tip: on the iPad, use Safari's Share → **Add to Home Screen** to get a
full-screen app without browser chrome.

## How it works

- `index.html` is a full-screen canvas with Apple Pencil support:
  pressure-sensitive strokes, palm rejection (touch is ignored once a pencil
  has been used), 5 colors, 4 sizes, eraser, undo, clear.
- **Snapshot** POSTs the canvas as a PNG to the server, which writes it to
  `snapshots/sketch-YYYYMMDD-HHMMSS-mmm.png` (always a new timestamped file,
  never overwritten).
- To show an agent your latest sketch, just say "look at my sketch" — it reads
  the newest file in `sketchpad/snapshots/`.

## Notes

- Port **4747**. Snapshots include a white background baked in.
- Drawing survives rotation/resize and is NOT cleared by taking a snapshot.
