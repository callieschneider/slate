# Sketchpad — live shared canvas

One tldraw canvas, live-synced across every device. Draw with Apple Pencil or
finger, paste images, paste text, drop files, add sticky notes — from iPad,
iPhone, or any browser. Everyone (including the agent) sees the same canvas in
real time. No save button; state persists on disk across restarts.

## Run

```bash
npm start          # serves the built app on port 4747
```

Open `http://<Mac LAN IP>:4747` on any device on the same WiFi
(the server prints the URLs on startup). On iPad/iPhone: Safari →
Share → **Add to Home Screen** for a full-screen app.

After changing client code (`src/`): `npm run build`, then reload devices.
After changing `server/index.js`: restart the server.

## How agents look at the canvas

Open `http://localhost:4747` in the IDE browser, then:

```js
// window.editor is exposed by App.jsx onMount
window.editor.zoomToFit()
```

and take a screenshot. Shape data is also readable server-side from
`data/canvas.json` (tldraw RoomSnapshot).

## Architecture

- `src/App.jsx` — tldraw editor + `useSync` client, connects to `ws(s)://host/connect/main`
- `server/index.js` — zero-framework Node server:
  - serves `dist/` (built client)
  - `/connect` websocket → single `TLSocketRoom` (`@tldraw/sync-core`), the
    authoritative document
  - `/uploads/:id` PUT/GET → pasted/dropped images & files stored in `data/uploads/`
  - persists the room to `data/canvas.json` (1s debounce after changes + every 30s + on shutdown)
- Port **4747**. Single shared room (`main`).

## v1

The original snapshot-button sketchpad lives in git history (`v1` commit).
Old snapshots remain in `snapshots/`.
