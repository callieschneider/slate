---
name: slate-canvas
description: Slate — a live shared canvas between you and your AI agent. Use when the user says "look at my board/canvas/slate", asks you to put something on a board for them to see, draw on, or respond to, wants to review options visually, or when you want to ask a question they can answer by drawing, writing, or pressing buttons from any device. Works from any project — each project gets its own conversation with boards.
---

# Slate — live shared canvas

One always-on local site where the user (tablet/phone/desktop) and agents
share live canvases. Everything syncs over websockets in real time: when you
write shapes via the HTTP API the user watches them appear; when they draw,
you look whenever you're woken. SLATE_DIR below = wherever this repo lives.

## Start / check the server (port 4747)

```bash
curl -s http://localhost:4747/health   # {"ok":true,...} means running
# if not running:
cd SLATE_DIR && npm start              # background it
```

The user opens `http://<host LAN IP>:4747#<conversation>/<board>` (the server
prints LAN IPs on startup). The left tree switches projects and boards.

## Organization

- **Conversation** = one per project (id = project slug).
- **Board** = a canvas within a conversation.
- Create your project's conversation on first use:

```bash
curl -s -X POST localhost:4747/api/conversations -H 'Content-Type: application/json' \
  -d '{"id":"<project-slug>","name":"<Project Name>"}'
```

## HTTP API (agents)

```
GET  /api/registry                            all conversations + boards
POST /api/conversations {id?, name}           create conversation
POST /api/boards {conversation, id?, name}    create board (rename: existing id + new name)
DELETE /api/board/<conv>/<board>              delete board
POST /api/boards/move {conversation, board, to}  move board between conversations
DELETE /api/conversation/<conv>               delete conversation + all its boards
GET  /api/board/<conv>/<board>                {shapes:[...]} full board as JSON
POST /api/board/<conv>/<board>/ops            {"ops":[{"op":"put","shape":{...}} | {"op":"del","id":"..."}]}
GET  /api/events?since=<ms-epoch>             user interactions
PUT  /uploads/<filename>                      upload binary (images); GET serves it
```

Writes broadcast live to every open device.

## Shape schemas (world coordinates, y down)

```
stroke: {id, type:'stroke', z, color, pts:[[x,y,width],...]}
image:  {id, type:'image',  z, x, y, w, h, src:'/uploads/<file>'}
text:   {id, type:'text',   z, x, y, size, color, text}
button: {id, type:'button', z, x, y, w, h, label, color}      // tap -> event 'button'
        // + action:'clear-zone', zoneId: wipes user ink inside that zone
slider: {id, type:'slider', z, x, y, w, h, label, min, max, value, color}   // -> 'slider' {value}
field:  {id, type:'field',  z, x, y, w, h, label, value}      // tap-to-type -> 'field' {value}
choice: {id, type:'choice', z, x, y, w, h, label, options, value, color}    // -> 'choice' {value}
toggle: {id, type:'toggle', z, x, y, w, h, label, value, color}             // -> 'toggle' {value}
link:   {id, type:'link',   z, x, y, w, h, label, url}
zone:   {id, type:'zone',   z, x, y, w, h, label}             // dashed region, draw-through
card:   {id, type:'card',   z, x, y, w, h, label, accent}     // panel container, draw-through
embed:  {id, type:'embed',  z, x, y, w, h, label, src}        // LIVE HTML iframe in world space
```

Interactive shapes accept `chrome:'skin'` — render only moving parts, for
placement over generated art. Prefix your shape ids (`agent-...`) and only
ever delete your own.

## BLOCKING ON USER INPUT (the core pattern)

**IRON RULE: if your turn ends with the user invited to interact with a
board, start the watcher FIRST.**

1. Post controls (question + buttons, or material + one Submit button).
2. Run in a background shell with output notification on `INPUT_RECEIVED`:

```bash
node SLATE_DIR/scripts/wait-for-input.mjs --board <conv>/<board> --shape <submit-id>
# add --kinds button,slider,field,choice,toggle and --count N as needed
```

3. End your turn; the press wakes you.
4. **On wake, evaluate EVERY input area:** read the board JSON (all control
   values + strokes/text/images) AND screenshot the board in a browser if
   strokes exist — handwriting needs vision. To look: open the board URL,
   run `window.sk.zoomToFit()` via devtools/CDP, screenshot.
5. Clean up or re-label your controls for the next round.

## Embeds — dense HTML panels inside the canvas

Write a page into `SLATE_DIR/public/pages/`, post an `embed` shape with
`src:'/pages/<name>.html'`. Include the bridge for events:

```html
<script src="/pages/sketchpad-bridge.js"></script>
<button data-sk-label="Ship it">Ship it</button>  <!-- click -> event feed -->
```

## AI-skinned dashboards

1. Lay out working controls on a 1920x1080 rect at (0,0); frame the camera
   1:1 and screenshot -> wireframe reference.
2. Generate a 16:9 skin from the wireframe. Demand: identical control
   positions/sizes, app toolbars removed, ALL CONTROLS IN NEUTRAL EMPTY STATE
   (no thumbs, no fills, no knobs, no selected segments, no value readouts).
3. Upload the PNG, post it as a full-rect `image` (low z), switch controls to
   `chrome:'skin'` (higher z), and calibrate their coords onto the rendered
   housings (generators drift ~5-10%).
4. Leave an empty "agent bay" region in the art for per-task content so the
   skin never needs regenerating for day-to-day use.

## Design system (make it look like a dashboard)

Compose on `card` shapes with accent dots; ~40px padding, buttons 230-250x64,
sliders/fields/choices ~640 wide; palette: green #149a4c / #34c759, red
#e0322f, blue #1a6ee0, orange #f5a11a, violet #8e44e8, gray #6b6b74. Every
free-draw zone gets a `clear-zone` button next to its Submit.
