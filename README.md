# Slate

**A live shared canvas between you and your AI agents.**

Slate is a self-hosted, multi-device whiteboard platform built as an
agent⇄human interface: you draw, write, tap, slide, and pick from any device
(iPad + Apple Pencil, phone, desktop); agents read and write the same boards
over a simple HTTP API in real time — and can *block until you respond*, so
you answer questions by touch instead of typing.

100% self-contained: no frameworks, no build step, no accounts, no licenses.
One dependency (`ws`).

## Features

- **Infinite vector canvas** — pressure ink (Apple Pencil with palm
  rejection), text, photos, ~10 orders of magnitude of zoom, realtime sync
  across every open device.
- **Projects & boards** — left-hand tree, organized by project; create,
  rename, delete (long-press a board).
- **Interactive primitives** — buttons, sliders, tap-to-type fields,
  segmented choices, toggles, link tiles, zones, cards. Every interaction
  lands in an event feed agents can block on (`scripts/wait-for-input.mjs`).
- **HTML embeds** — real HTML panels living inside the canvas, pan/zoom
  native, wired to the same event feed. Density without limits.
- **AI-skinned dashboards** — generate console art from a wireframe of your
  layout, overlay invisible controls, and get photoreal interactive surfaces
  whose state changes cost nothing.
- **Any color, any size** — hold a swatch to redefine it, recents row, and a
  drag-to-size brush. Dark mode. Left/right-handed layouts. Panels snap to
  edges and reorient.

## Install

```bash
git clone <this repo> slate && cd slate
./install.sh          # npm install + registers the Cursor agent skill
npm start             # port 4747; LAN URLs print on startup
```

Open `http://<host>:4747` on any device on your network. On iPad/iPhone:
Safari → Share → **Add to Home Screen**.

The installer writes the agent skill to `~/.cursor/skills/slate-canvas/` so
Cursor agents on this machine know how to create boards, post controls, wait
for your input, and read what you drew. The full agent contract is in
[`skill/SKILL.md`](skill/SKILL.md).

## How agents use it

```
GET  /api/registry                          conversations + boards
POST /api/conversations {id?, name}
POST /api/boards {conversation, id?, name}
GET  /api/board/<conv>/<board>              full board JSON
POST /api/board/<conv>/<board>/ops          put/del shapes, broadcast live
GET  /api/events?since=<ms>                 button/slider/field/choice/toggle events
PUT  /uploads/<file>                        images and files
```

The blocking-input loop: post a question + buttons (or a draw zone + Submit),
run `scripts/wait-for-input.mjs` in the background, end your turn — the
user's press wakes you with the answer, then you read the board JSON and
screenshot any handwriting.

## Fork it

It's MIT. The whole engine is three files (`server/index.js`,
`public/app.js`, `public/index.html`) plus a page or two. Make it yours.

## History

Built in one long night (and morning) of iteration between Callie and his
agent — from a snapshot-button sketchpad, through a tldraw phase (dropped for
licensing), to a fully custom engine with palm-rejection telemetry wars,
multi-board sync, interactive primitives, HTML embeds, and AI-generated
console skins. The folder is still named `sketchpad/` locally out of respect
for the journey.
