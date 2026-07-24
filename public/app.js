/* Sketchpad v3 — our own multi-device live whiteboard. */
"use strict";

// ============================== constants ==============================

const COLORS = ["#1d1d21", "#e0322f", "#1a6ee0", "#149a4c", "#f5a11a", "#8e44e8"];
const SIZES = { S: 3, M: 6, L: 12, XL: 22 }; // brush size in screen px at current zoom
const TEXT_SIZES = { S: 16, M: 24, L: 40, XL: 64 };
// 10 orders of magnitude, and the default view (100%) sits in the middle:
// 5 orders of zoom-out below you, 5 orders of zoom-in above you.
const MIN_ZOOM = 1e-5;
const MAX_ZOOM = 1e5;
const UNDO_MAX = 60;

const canvas = document.getElementById("canvas");
const overlay = document.getElementById("overlay");
const embedLayer = document.getElementById("embedLayer");
// alpha:false + desynchronized:true = lowest-latency 2d pipeline available
const baseCtx = canvas.getContext("2d", { alpha: false, desynchronized: true });
const octx = overlay.getContext("2d", { desynchronized: true });
// `ctx` is reassigned between the base and overlay passes so every draw
// helper works on whichever layer is active
let ctx = baseCtx;
const dpr = Math.max(window.devicePixelRatio || 1, 1);

// diagnostic ring buffer: every pointer event and every reason input is
// ignored gets recorded, so stroke drops can be diagnosed from real data
const DIAG = [];
function diag(kind, e, extra) {
  const entry = {
    t: Math.round(performance.now()),
    kind,
    ...(e ? { pt: e.pointerType, id: e.pointerId } : {}),
    ...(e && e.pointerType === "touch"
      ? { w: Math.round(e.width || 0), h: Math.round(e.height || 0) }
      : {}),
    ...(extra || {}),
  };
  DIAG.push(entry);
  if (DIAG.length > 400) DIAG.shift();
  // anomalies phone home so any agent can read them via GET /api/events
  const phoneHome =
    kind === "drop" || kind === "cancel" || kind === "pen-preempt" ||
    kind === "palm-evict" || kind === "doc-down" || kind === "hello";
  if (phoneHome) {
    try { sendRaw({ t: "event", kind: "diag", diag: entry }); } catch {}
  }
}

const uid = () =>
  crypto.randomUUID ? crypto.randomUUID() : Date.now() + "-" + Math.random().toString(36).slice(2);

// ---------- room routing: #conversation/board ----------
function parseRoom() {
  const parts = decodeURIComponent(location.hash.slice(1)).split("/").filter(Boolean);
  return { conv: parts[0] || "sketchpad", board: parts[1] || "main" };
}
const ROOM = parseRoom();
window.addEventListener("hashchange", () => location.reload());

// ============================== state ==============================

const shapes = new Map(); // id -> shape
let zCounter = 1;

let tool = "draw";
let color = COLORS[0];
let selectedId = null;
let editingTextId = null;
let pressedButtonId = null;
let dirty = true;
let theme = "light"; // set from prefs at boot

// In dark mode, near-black ink and neutral grays remap so nothing vanishes.
// Canonical colors stay in the shape data — this is render-time only.
const INK_MAP_DARK = {
  "#1d1d21": "#ececf1",
  "#111111": "#ececf1",
  "#3c3c46": "#d5d5dc",
  "#6b6b74": "#a6a6b0",
  "#8a8a94": "#95959f",
};
const ink = (c) => (theme === "dark" ? INK_MAP_DARK[c] || c : c);

const camera = { x: 0, y: 0, z: 1 };

// ============================== sync ==============================

let ws = null;
let wsOpen = false;
let reconnectDelay = 800;
let initSeen = false;
const outbox = [];

function connect() {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  ws = new WebSocket(
    `${proto}://${location.host}/ws?room=${encodeURIComponent(ROOM.conv + "/" + ROOM.board)}`
  );
  ws.onopen = () => {
    wsOpen = true;
    reconnectDelay = 800;
    setStatus(true);
    while (outbox.length) ws.send(outbox.shift());
    diag("hello", null, {
      standalone: navigator.standalone === true,
      ua: navigator.userAgent.slice(0, 80),
    });
  };
  ws.onclose = () => {
    wsOpen = false;
    setStatus(false);
    setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 1.6, 10_000);
  };
  ws.onerror = () => ws.close();
  ws.onmessage = (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.t === "init") {
      shapes.clear();
      for (const s of msg.shapes) {
        shapes.set(s.id, s);
        zCounter = Math.max(zCounter, (s.z || 0) + 1);
      }
      dirty = true;
      // Dashboard-style boards open in interaction mode (pan): taps hit
      // controls, drags navigate, nothing inks by accident. Drawing boards
      // open with the pen ready. Only on first load, never on reconnect.
      if (!initSeen) {
        initSeen = true;
        const interactive = [...shapes.values()].filter((s) =>
          ["button", "slider", "choice", "toggle", "field", "embed"].includes(s.type)
        ).length;
        setTool(interactive >= 3 ? "pan" : "draw");
        // ?fit=1 -> auto zoom-to-fit after load (headless agent snapshots)
        if (new URLSearchParams(location.search).get("fit")) {
          zoomToFit();
          document.title = "Slate \u2713fit";  // readiness marker
        }
      }
    } else if (msg.t === "ops") {
      for (const op of msg.ops) {
        if (op.op === "put") {
          shapes.set(op.shape.id, op.shape);
          zCounter = Math.max(zCounter, (op.shape.z || 0) + 1);
        } else if (op.op === "del") {
          shapes.delete(op.id);
          if (selectedId === op.id) setSelected(null);
        }
      }
      dirty = true;
    } else if (msg.t === "presence") {
      setOnline(msg.online);
    } else if (msg.t === "boardDeleted") {
      toast("This board was deleted");
      setTimeout(() => goTo(ROOM.conv, "main"), 800);
    } else if (msg.t === "boardMoved") {
      toast("This board moved projects");
      setTimeout(() => goTo(msg.conv, msg.board), 600);
    }
  };
}

function sendOps(ops) {
  sendRaw({ t: "ops", ops });
}

function sendRaw(msg) {
  const data = JSON.stringify(msg);
  if (wsOpen) ws.send(data);
  else outbox.push(data);
}

function putShape(shape, { broadcast = true } = {}) {
  shapes.set(shape.id, shape);
  if (broadcast) sendOps([{ op: "put", shape }]);
  dirty = true;
}
function delShape(id, { broadcast = true } = {}) {
  shapes.delete(id);
  if (selectedId === id) setSelected(null);
  if (broadcast) sendOps([{ op: "del", id }]);
  dirty = true;
}

// ============================== undo / redo ==============================

const undoStack = [];
const redoStack = [];

function pushUndo(entries) {
  if (!entries.length) return;
  undoStack.push(entries);
  if (undoStack.length > UNDO_MAX) undoStack.shift();
  redoStack.length = 0;
  updateBar();
}

function applyEntries(entries, dir) {
  const ops = [];
  for (const e of entries) {
    const target = dir === "undo" ? e.before : e.after;
    if (target) {
      shapes.set(e.id, target);
      ops.push({ op: "put", shape: target });
    } else {
      shapes.delete(e.id);
      if (selectedId === e.id) setSelected(null);
      ops.push({ op: "del", id: e.id });
    }
  }
  sendOps(ops);
  dirty = true;
}

function undo() {
  const entries = undoStack.pop();
  if (!entries) return;
  applyEntries(entries, "undo");
  redoStack.push(entries);
  updateBar();
}
function redo() {
  const entries = redoStack.pop();
  if (!entries) return;
  applyEntries(entries, "redo");
  undoStack.push(entries);
  updateBar();
}

const snap = (s) => (s ? JSON.parse(JSON.stringify(s)) : null);

// ============================== camera ==============================

const toWorld = (sx, sy) => ({ x: sx / camera.z + camera.x, y: sy / camera.z + camera.y });
const toScreen = (wx, wy) => ({ x: (wx - camera.x) * camera.z, y: (wy - camera.y) * camera.z });

function zoomAt(sx, sy, factor) {
  const before = toWorld(sx, sy);
  camera.z = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, camera.z * factor));
  const after = toWorld(sx, sy);
  camera.x += before.x - after.x;
  camera.y += before.y - after.y;
  dirty = true;
  updateZoomLabel();
}

function zoomToFit() {
  if (!shapes.size) {
    camera.x = 0; camera.y = 0; camera.z = 1;
  } else {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const s of shapes.values()) {
      const b = getBBox(s);
      minX = Math.min(minX, b.x); minY = Math.min(minY, b.y);
      maxX = Math.max(maxX, b.x + b.w); maxY = Math.max(maxY, b.y + b.h);
    }
    const pad = 60;
    const vw = window.innerWidth, vh = window.innerHeight;
    const z = Math.min(
      MAX_ZOOM,
      Math.max(MIN_ZOOM, Math.min(vw / (maxX - minX + pad * 2), vh / (maxY - minY + pad * 2)))
    );
    camera.z = Math.min(z, 2);
    camera.x = (minX + maxX) / 2 - vw / camera.z / 2;
    camera.y = (minY + maxY) / 2 - vh / camera.z / 2;
  }
  dirty = true;
  updateZoomLabel();
}

// ============================== geometry / hit testing ==============================

const textMeasureCtx = document.createElement("canvas").getContext("2d");

function textMetrics(shape) {
  textMeasureCtx.font = `500 ${shape.size}px -apple-system, "SF Pro", "Segoe UI", sans-serif`;
  const lines = shape.text.split("\n");
  let w = 0;
  for (const line of lines) w = Math.max(w, textMeasureCtx.measureText(line || " ").width);
  return { w, h: lines.length * shape.size * 1.3, lines };
}

function getBBox(s) {
  if (s.type === "stroke") {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, maxW = 0;
    for (const [x, y, w] of s.pts) {
      minX = Math.min(minX, x); minY = Math.min(minY, y);
      maxX = Math.max(maxX, x); maxY = Math.max(maxY, y);
      maxW = Math.max(maxW, w);
    }
    const r = maxW / 2;
    return { x: minX - r, y: minY - r, w: maxX - minX + maxW, h: maxY - minY + maxW };
  }
  if (s.type === "geo") {
    const pad = (s.strokeW || 2) / 2;
    return {
      x: Math.min(s.x, s.x + s.w) - pad,
      y: Math.min(s.y, s.y + s.h) - pad,
      w: Math.abs(s.w) + pad * 2,
      h: Math.abs(s.h) + pad * 2,
    };
  }
  if (["image", "button", "slider", "field", "link", "zone", "card", "choice", "toggle", "embed"].includes(s.type))
    return { x: s.x, y: s.y, w: s.w, h: s.h };
  if (s.type === "text") {
    const m = textMetrics(s);
    return { x: s.x, y: s.y, w: m.w, h: m.h };
  }
  return { x: 0, y: 0, w: 0, h: 0 };
}

function distToSegment(p, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  const px = a.x + t * dx - p.x, py = a.y + t * dy - p.y;
  return Math.hypot(px, py);
}

function hitShape(pt, pad, { includeZones = false } = {}) {
  const ordered = [...shapes.values()].sort((a, b) => (b.z || 0) - (a.z || 0));
  for (const s of ordered) {
    if (s.type === "embed") continue; // embeds are DOM — interaction happens there
    if ((s.type === "zone" || s.type === "card") && !includeZones) continue; // containers are draw-through
    if (s.type === "stroke") {
      const b = getBBox(s);
      if (pt.x < b.x - pad || pt.x > b.x + b.w + pad || pt.y < b.y - pad || pt.y > b.y + b.h + pad) continue;
      const pts = s.pts;
      if (pts.length === 1) {
        if (Math.hypot(pt.x - pts[0][0], pt.y - pts[0][1]) < pts[0][2] / 2 + pad) return s;
        continue;
      }
      for (let i = 1; i < pts.length; i++) {
        const w = Math.max(pts[i - 1][2], pts[i][2]);
        if (
          distToSegment(pt, { x: pts[i - 1][0], y: pts[i - 1][1] }, { x: pts[i][0], y: pts[i][1] }) <
          w / 2 + pad
        )
          return s;
      }
    } else {
      const b = getBBox(s);
      if (pt.x >= b.x - pad && pt.x <= b.x + b.w + pad && pt.y >= b.y - pad && pt.y <= b.y + b.h + pad)
        return s;
    }
  }
  return null;
}

// ============================== rendering ==============================

const FONT = '-apple-system, "SF Pro", "Segoe UI", sans-serif';

// rounded-rect path helper (roundRect isn't on every WebKit yet)
function rr(x, y, w, h, r) {
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(x, y, w, h, r);
  else ctx.rect(x, y, w, h);
}

// segmented-control geometry, shared by renderer and hit testing
function choicePills(s) {
  const n = (s.options || []).length || 1;
  const gap = Math.min(10, s.h * 0.1);
  const py = s.y + s.h * 0.4;
  const ph = s.h * 0.6;
  const pw = (s.w - gap * (n - 1)) / n;
  return { n, gap, py, ph, pw };
}

const imageCache = new Map(); // src -> {img, ready, bitmap}

// Photos are cached pre-scaled (max 2048px) — drawing a 12MP original every
// frame is what murders the frame rate on iPad.
function getImage(src) {
  let entry = imageCache.get(src);
  if (!entry) {
    const img = new Image();
    entry = { img, ready: false, bitmap: null };
    img.onload = () => {
      const MAX = 2048;
      const scale = Math.min(1, MAX / Math.max(img.naturalWidth, img.naturalHeight));
      if (scale < 1) {
        const c = document.createElement("canvas");
        c.width = Math.round(img.naturalWidth * scale);
        c.height = Math.round(img.naturalHeight * scale);
        c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
        entry.bitmap = c;
      } else {
        entry.bitmap = img;
      }
      entry.ready = true;
      dirty = true;
    };
    img.src = src;
    imageCache.set(src, entry);
  }
  return entry;
}

function resizeCanvas() {
  for (const c of [canvas, overlay]) {
    c.width = Math.round(window.innerWidth * dpr);
    c.height = Math.round(window.innerHeight * dpr);
    c.style.width = window.innerWidth + "px";
    c.style.height = window.innerHeight + "px";
  }
  dirty = true;
}
window.addEventListener("resize", () => {
  resizeCanvas();
  if (typeof applyLayout === "function") applyLayout();
});
resizeCanvas();

function drawStroke(s) {
  const pts = s.pts;
  ctx.strokeStyle = ink(s.color);
  ctx.fillStyle = ink(s.color);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  const minW = 0.5 / camera.z;
  if (pts.length === 1) {
    ctx.beginPath();
    ctx.arc(pts[0][0], pts[0][1], Math.max(pts[0][2], minW) / 2, 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  for (let i = 1; i < pts.length; i++) {
    ctx.lineWidth = Math.max((pts[i - 1][2] + pts[i][2]) / 2, minW);
    ctx.beginPath();
    ctx.moveTo(pts[i - 1][0], pts[i - 1][1]);
    ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.stroke();
  }
}

// paint just-added segments of the active stroke directly, with no full
// scene repaint — this keeps fast writing cheap no matter how busy the board
function paintSegments(s, fromIdx) {
  // new ink always renders above any embeds
  ctx = embedSplitZ() === Infinity ? baseCtx : octx;
  ctx.setTransform(
    dpr * camera.z, 0, 0, dpr * camera.z,
    -camera.x * camera.z * dpr, -camera.y * camera.z * dpr
  );
  ctx.strokeStyle = ink(s.color);
  ctx.fillStyle = ink(s.color);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  const pts = s.pts;
  const minW = 0.5 / camera.z;
  if (pts.length === 1) {
    ctx.beginPath();
    ctx.arc(pts[0][0], pts[0][1], Math.max(pts[0][2], minW) / 2, 0, Math.PI * 2);
    ctx.fill();
    return;
  }
  for (let i = Math.max(1, fromIdx); i < pts.length; i++) {
    ctx.lineWidth = Math.max((pts[i - 1][2] + pts[i][2]) / 2, minW);
    ctx.beginPath();
    ctx.moveTo(pts[i - 1][0], pts[i - 1][1]);
    ctx.lineTo(pts[i][0], pts[i][1]);
    ctx.stroke();
  }
}

// lowest z among embed shapes — the canvas render splits around it
function embedSplitZ() {
  let min = Infinity;
  for (const s of shapes.values()) {
    if (s.type === "embed") min = Math.min(min, s.z || 0);
  }
  return min;
}

function render() {
  requestAnimationFrame(render);
  if (!dirty) return;
  dirty = false;

  const splitZ = embedSplitZ();
  syncEmbeds();

  // base pass: background + everything below the embeds
  ctx = baseCtx;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = theme === "dark" ? "#17171b" : "#ffffff";
  ctx.fillRect(0, 0, window.innerWidth, window.innerHeight);
  applyCamera();
  const ordered = [...shapes.values()].sort((a, b) => (a.z || 0) - (b.z || 0));
  renderShapes(ordered.filter((s) => (s.z || 0) < splitZ || splitZ === Infinity));

  // overlay pass: everything above the embeds + the selection chrome
  ctx = octx;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
  applyCamera();
  if (splitZ !== Infinity) {
    renderShapes(ordered.filter((s) => (s.z || 0) >= splitZ && s.type !== "embed"));
  }
  renderSelection();
  ctx = baseCtx;
}

function applyCamera() {
  ctx.setTransform(
    dpr * camera.z, 0, 0, dpr * camera.z,
    -camera.x * camera.z * dpr, -camera.y * camera.z * dpr
  );
}

function renderShapes(list) {
  for (const s of list) {
    if (s.chrome === "skin") { drawSkinDynamic(s); continue; }
    if (s.type === "geo") {
      ctx.lineWidth = Math.max(s.strokeW || 2, 0.5 / camera.z);
      ctx.strokeStyle = ink(s.color);
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      if (s.geo === "line" || s.geo === "arrow") {
        ctx.beginPath();
        ctx.moveTo(s.x, s.y);
        ctx.lineTo(s.x + s.w, s.y + s.h);
        ctx.stroke();
        if (s.geo === "arrow") {
          const ang = Math.atan2(s.h, s.w);
          const len = Math.max(ctx.lineWidth * 3.5, 10 / camera.z);
          const ex = s.x + s.w, ey = s.y + s.h;
          ctx.beginPath();
          ctx.moveTo(ex, ey);
          ctx.lineTo(ex - len * Math.cos(ang - 0.5), ey - len * Math.sin(ang - 0.5));
          ctx.moveTo(ex, ey);
          ctx.lineTo(ex - len * Math.cos(ang + 0.5), ey - len * Math.sin(ang + 0.5));
          ctx.stroke();
        }
      } else {
        ctx.beginPath();
        if (s.geo === "ellipse") {
          ctx.ellipse(s.x + s.w / 2, s.y + s.h / 2, Math.abs(s.w / 2), Math.abs(s.h / 2), 0, 0, Math.PI * 2);
        } else {
          ctx.rect(Math.min(s.x, s.x + s.w), Math.min(s.y, s.y + s.h), Math.abs(s.w), Math.abs(s.h));
        }
        if (s.fill) {
          ctx.fillStyle = ink(s.fill);
          ctx.fill();
        }
        ctx.stroke();
      }
      continue;
    }
    if (s.type === "stroke") drawStroke(s);
    else if (s.type === "image") {
      const entry = getImage(s.src);
      if (entry.ready) ctx.drawImage(entry.bitmap, s.x, s.y, s.w, s.h);
      else {
        ctx.fillStyle = "rgba(0,0,0,0.06)";
        ctx.fillRect(s.x, s.y, s.w, s.h);
      }
    } else if (s.type === "text") {
      if (s.id === editingTextId) continue;
      ctx.fillStyle = ink(s.color);
      ctx.font = `500 ${s.size}px -apple-system, "SF Pro", "Segoe UI", sans-serif`;
      ctx.textBaseline = "top";
      ctx.textAlign = "start";
      const lines = s.text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        ctx.fillText(lines[i], s.x, s.y + i * s.size * 1.3 + s.size * 0.15);
      }
    } else if (s.type === "button") {
      const r = Math.min(14, s.h * 0.28);
      rr(s.x, s.y, s.w, s.h, r);
      ctx.fillStyle = s.color || "#1a6ee0";
      ctx.fill();
      if (s.id === pressedButtonId) {
        ctx.fillStyle = "rgba(255,255,255,0.3)";
        ctx.fill();
      }
      ctx.fillStyle = "#ffffff";
      ctx.font = `600 ${s.h * 0.38}px ${FONT}`;
      ctx.textBaseline = "middle";
      ctx.textAlign = "center";
      ctx.fillText(s.label || "Button", s.x + s.w / 2, s.y + s.h / 2 + s.h * 0.02);
      ctx.textAlign = "start";
    } else if (s.type === "link") {
      const r = Math.min(14, s.h * 0.28);
      rr(s.x, s.y, s.w, s.h, r);
      ctx.fillStyle = "rgba(26,110,224,0.07)";
      ctx.fill();
      ctx.strokeStyle = s.color || "#1a6ee0";
      ctx.lineWidth = Math.max(2, s.h * 0.035);
      rr(s.x, s.y, s.w, s.h, r);
      ctx.stroke();
      ctx.fillStyle = s.color || "#1a6ee0";
      ctx.font = `600 ${s.h * 0.34}px ${FONT}`;
      ctx.textBaseline = "middle";
      ctx.textAlign = "center";
      ctx.fillText(`${s.label || "Open"}  \u2197`, s.x + s.w / 2, s.y + s.h / 2 + s.h * 0.02);
      ctx.textAlign = "start";
    } else if (s.type === "slider") {
      const min = s.min ?? 0, max = s.max ?? 100, val = s.value ?? min;
      const t = (val - min) / (max - min || 1);
      ctx.fillStyle = ink("#3c3c46");
      ctx.font = `600 ${s.h * 0.3}px ${FONT}`;
      ctx.textBaseline = "top";
      ctx.textAlign = "start";
      ctx.fillText(s.label || "", s.x, s.y);
      ctx.textAlign = "end";
      ctx.fillText(String(val), s.x + s.w, s.y);
      ctx.textAlign = "start";
      const pad = s.h * 0.22;
      const ty = s.y + s.h * 0.72, th = s.h * 0.14;
      rr(s.x + pad, ty - th / 2, s.w - pad * 2, th, th / 2);
      ctx.fillStyle = theme === "dark" ? "#3a3a44" : "#d9d9e0";
      ctx.fill();
      const tx = s.x + pad + t * (s.w - pad * 2);
      rr(s.x + pad, ty - th / 2, tx - (s.x + pad), th, th / 2);
      ctx.fillStyle = s.color || "#1a6ee0";
      ctx.fill();
      ctx.beginPath();
      ctx.arc(tx, ty, s.h * 0.2, 0, Math.PI * 2);
      ctx.fillStyle = "#ffffff";
      ctx.fill();
      ctx.strokeStyle = theme === "dark" ? "#55555f" : "#b9b9c4";
      ctx.lineWidth = Math.max(1, s.h * 0.02);
      ctx.stroke();
    } else if (s.type === "field") {
      if (s.id === editingTextId) continue;
      ctx.fillStyle = ink("#6b6b74");
      ctx.font = `600 ${s.h * 0.22}px ${FONT}`;
      ctx.textBaseline = "bottom";
      ctx.fillText(s.label || "", s.x + s.h * 0.08, s.y - s.h * 0.06);
      rr(s.x, s.y, s.w, s.h, Math.min(12, s.h * 0.2));
      ctx.fillStyle = theme === "dark" ? "#232329" : "#ffffff";
      ctx.fill();
      ctx.strokeStyle = theme === "dark" ? "#43434d" : "#c9c9d4";
      ctx.lineWidth = Math.max(1.5, s.h * 0.025);
      rr(s.x, s.y, s.w, s.h, Math.min(12, s.h * 0.2));
      ctx.stroke();
      ctx.textBaseline = "middle";
      if (s.value) {
        ctx.fillStyle = ink("#1d1d21");
        ctx.font = `500 ${s.h * 0.34}px ${FONT}`;
        ctx.fillText(s.value.split("\n")[0], s.x + s.h * 0.25, s.y + s.h / 2);
      } else {
        ctx.fillStyle = "#a8a8b2";
        ctx.font = `400 ${s.h * 0.32}px ${FONT}`;
        ctx.fillText("Tap to type\u2026", s.x + s.h * 0.25, s.y + s.h / 2);
      }
    } else if (s.type === "zone") {
      ctx.strokeStyle = theme === "dark" ? "rgba(255,255,255,0.28)" : "rgba(29,29,33,0.22)";
      ctx.lineWidth = 1.5 / camera.z < 1.5 ? 1.5 : 1.5 / camera.z;
      ctx.setLineDash([10, 7]);
      rr(s.x, s.y, s.w, s.h, 18);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = ink("#8a8a94");
      ctx.font = `700 ${s.labelSize || 17}px ${FONT}`;
      ctx.textBaseline = "bottom";
      ctx.fillText((s.label || "").toUpperCase(), s.x + 6, s.y - 8);
    } else if (s.type === "card") {
      ctx.save();
      ctx.shadowColor = theme === "dark" ? "rgba(0,0,0,0.5)" : "rgba(20,20,40,0.10)";
      ctx.shadowBlur = 26;
      ctx.shadowOffsetY = 8;
      rr(s.x, s.y, s.w, s.h, 24);
      ctx.fillStyle = theme === "dark" ? "#1e1e25" : "#ffffff";
      ctx.fill();
      ctx.restore();
      ctx.strokeStyle = theme === "dark" ? "rgba(255,255,255,0.08)" : "#e6e6ec";
      ctx.lineWidth = 1.5;
      rr(s.x, s.y, s.w, s.h, 24);
      ctx.stroke();
      if (s.label) {
        if (s.accent) {
          ctx.fillStyle = s.accent;
          ctx.beginPath();
          ctx.arc(s.x + 36, s.y + 42, 6, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.fillStyle = ink("#8a8a94");
        ctx.font = `700 15px ${FONT}`;
        ctx.textBaseline = "middle";
        let lx = s.x + (s.accent ? 54 : 32);
        ctx.fillText(s.label.toUpperCase(), lx, s.y + 42);
      }
    } else if (s.type === "choice") {
      ctx.fillStyle = ink("#3c3c46");
      ctx.font = `600 ${s.h * 0.24}px ${FONT}`;
      ctx.textBaseline = "top";
      ctx.fillText(s.label || "", s.x, s.y);
      const { gap, py, ph, pw } = choicePills(s);
      ctx.font = `600 ${ph * 0.4}px ${FONT}`;
      ctx.textBaseline = "middle";
      ctx.textAlign = "center";
      (s.options || []).forEach((opt, i) => {
        const px = s.x + i * (pw + gap);
        rr(px, py, pw, ph, ph * 0.28);
        const selected = opt === s.value;
        ctx.fillStyle = selected
          ? s.color || "#1a6ee0"
          : theme === "dark" ? "#2c2c35" : "#ececf1";
        ctx.fill();
        ctx.fillStyle = selected ? "#ffffff" : ink("#3c3c46");
        ctx.fillText(opt, px + pw / 2, py + ph / 2 + ph * 0.02);
      });
      ctx.textAlign = "start";
    } else if (s.type === "toggle") {
      const th = s.h, tw = th * 1.75;
      rr(s.x, s.y, tw, th, th / 2);
      ctx.fillStyle = s.value ? s.color || "#34c759" : theme === "dark" ? "#3a3a44" : "#d9d9e0";
      ctx.fill();
      ctx.beginPath();
      const kx = s.value ? s.x + tw - th / 2 : s.x + th / 2;
      ctx.arc(kx, s.y + th / 2, th * 0.42, 0, Math.PI * 2);
      ctx.fillStyle = "#ffffff";
      ctx.fill();
      ctx.fillStyle = ink("#3c3c46");
      ctx.font = `500 ${th * 0.55}px ${FONT}`;
      ctx.textBaseline = "middle";
      ctx.fillText(s.label || "", s.x + tw + th * 0.4, s.y + th / 2);
    }
  }

}

function renderSelection() {
  const sel = selectedId && shapes.get(selectedId);
  if (!sel) return;
  const b = getBBox(sel);
  const pad = 8 / camera.z;
  const x = b.x - pad, y = b.y - pad, w = b.w + pad * 2, h = b.h + pad * 2;
  ctx.strokeStyle = "#1a6ee0";
  ctx.lineWidth = 1.5 / camera.z;
  ctx.setLineDash([6 / camera.z, 4 / camera.z]);
  ctx.strokeRect(x, y, w, h);
  ctx.setLineDash([]);
  const hs = 11 / camera.z;
  ctx.fillStyle = "#ffffff";
  for (const [cx, cy] of [[x, y], [x + w, y], [x, y + h], [x + w, y + h]]) {
    ctx.fillRect(cx - hs / 2, cy - hs / 2, hs, hs);
    ctx.strokeRect(cx - hs / 2, cy - hs / 2, hs, hs);
  }
}

// skin mode: the AI-generated image renders the control's housing; we draw
// only the moving parts so state changes are instant and free
function drawSkinDynamic(s) {
  if (s.type === "button" || s.type === "link") {
    if (s.id === pressedButtonId) {
      rr(s.x, s.y, s.w, s.h, Math.min(14, s.h * 0.28));
      ctx.fillStyle = "rgba(255,255,255,0.3)";
      ctx.fill();
    }
  } else if (s.type === "slider") {
    const min = s.min ?? 0, max = s.max ?? 100, val = s.value ?? min;
    const t = (val - min) / (max - min || 1);
    const pad = s.h * 0.22;
    const ty = s.y + s.h * 0.72, th = s.h * 0.14;
    const tx = s.x + pad + t * (s.w - pad * 2);
    rr(s.x + pad, ty - th / 2, tx - (s.x + pad), th, th / 2);
    ctx.fillStyle = hexA(s.color || "#1a6ee0", 0.65);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(tx, ty, s.h * 0.2, 0, Math.PI * 2);
    ctx.fillStyle = "#ffffff";
    ctx.fill();
    ctx.strokeStyle = s.color || "#1a6ee0";
    ctx.lineWidth = Math.max(1.5, s.h * 0.03);
    ctx.stroke();
  } else if (s.type === "toggle") {
    const th = s.h, tw = th * 1.75;
    const kx = s.value ? s.x + tw - th / 2 : s.x + th / 2;
    ctx.beginPath();
    ctx.arc(kx, s.y + th / 2, th * 0.42, 0, Math.PI * 2);
    ctx.fillStyle = s.value ? s.color || "#34c759" : "#9a9aa4";
    ctx.fill();
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = Math.max(1.5, th * 0.06);
    ctx.stroke();
  } else if (s.type === "choice") {
    const { gap, py, ph, pw } = choicePills(s);
    const idx = (s.options || []).indexOf(s.value);
    if (idx >= 0) {
      rr(s.x + idx * (pw + gap), py, pw, ph, ph * 0.28);
      ctx.fillStyle = hexA(s.color || "#1a6ee0", 0.4);
      ctx.fill();
      ctx.strokeStyle = s.color || "#1a6ee0";
      ctx.lineWidth = Math.max(1.5, ph * 0.05);
      rr(s.x + idx * (pw + gap), py, pw, ph, ph * 0.28);
      ctx.stroke();
    }
  } else if (s.type === "field") {
    if (s.id === editingTextId) return;
    ctx.fillStyle = s.textColor || "#ececf1";
    ctx.font = `500 ${s.h * 0.34}px ${FONT}`;
    ctx.textBaseline = "middle";
    ctx.fillText(s.value || "", s.x + s.h * 0.25, s.y + s.h / 2);
  }
}

function hexA(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}
requestAnimationFrame(render);

// ============================== embeds: HTML panels in world space ==============================

const embedWraps = new Map(); // shape id -> {wrap, iframe, title, src}

function syncEmbeds() {
  const seen = new Set();
  for (const s of shapes.values()) {
    if (s.type !== "embed") continue;
    seen.add(s.id);
    let e = embedWraps.get(s.id);
    if (!e) {
      const wrap = document.createElement("div");
      wrap.className = "embedWrap";
      const bar = document.createElement("div");
      bar.className = "embedBar";
      const title = document.createElement("span");
      const close = document.createElement("button");
      close.className = "embedClose";
      close.textContent = "\u2715";
      bar.append(title, close);
      const iframe = document.createElement("iframe");
      iframe.src = s.src;
      wrap.append(bar, iframe);
      embedLayer.appendChild(wrap);
      e = { wrap, iframe, title, src: s.src };
      embedWraps.set(s.id, e);
      wireEmbedBar(s.id, bar, close);
    }
    if (e.src !== s.src) {
      e.iframe.src = s.src;
      e.src = s.src;
    }
    e.title.textContent = s.label || "";
    e.wrap.style.left = s.x + "px";
    e.wrap.style.top = s.y + "px";
    e.wrap.style.width = s.w + "px";
    e.wrap.style.height = s.h + "px";
    e.wrap.style.zIndex = String(Math.round(s.z || 0));
  }
  for (const [id, e] of embedWraps) {
    if (!seen.has(id)) {
      e.wrap.remove();
      embedWraps.delete(id);
    }
  }
  embedLayer.style.transform =
    `translate(${-camera.x * camera.z}px, ${-camera.y * camera.z}px) scale(${camera.z})`;
}

function wireEmbedBar(id, bar, close) {
  bar.addEventListener("pointerdown", (e) => {
    if (e.target === close) return;
    e.preventDefault();
    e.stopPropagation();
    try { bar.setPointerCapture(e.pointerId); } catch {}
    const orig = snap(shapes.get(id));
    if (!orig) return;
    const start = { x: e.clientX, y: e.clientY };
    let lastSync = 0;
    const move = (ev) => {
      const live = shapes.get(id);
      if (!live) return;
      const moved = {
        ...live,
        x: orig.x + (ev.clientX - start.x) / camera.z,
        y: orig.y + (ev.clientY - start.y) / camera.z,
      };
      shapes.set(id, moved);
      dirty = true;
      const now = performance.now();
      if (now - lastSync > 140) {
        lastSync = now;
        sendOps([{ op: "put", shape: moved }]);
      }
    };
    const up = () => {
      bar.removeEventListener("pointermove", move);
      bar.removeEventListener("pointerup", up);
      const after = shapes.get(id);
      if (after) {
        sendOps([{ op: "put", shape: after }]);
        pushUndo([{ id, before: orig, after: snap(after) }]);
      }
    };
    bar.addEventListener("pointermove", move);
    bar.addEventListener("pointerup", up);
  });
  close.addEventListener("click", async () => {
    const ok = await showModal({ title: "Remove this panel?", okLabel: "Remove" });
    if (!ok) return;
    const before = snap(shapes.get(id));
    delShape(id);
    pushUndo([{ id, before, after: null }]);
  });
}

// bridge: pages inside embeds post {sketchpad:true, kind, label, value}
window.addEventListener("message", (e) => {
  const d = e.data;
  if (!d || d.sketchpad !== true) return;
  let embedId = null;
  for (const [id, w] of embedWraps) {
    if (w.iframe.contentWindow === e.source) embedId = id;
  }
  sendRaw({
    t: "event",
    kind: typeof d.kind === "string" ? d.kind : "button",
    shapeId: embedId,
    label: typeof d.label === "string" ? d.label : "",
    value: d.value,
  });
  toast(`Sent: ${d.label || d.kind || "input"}`);
});

// ============================== selection helpers ==============================

function setSelected(id) {
  selectedId = id;
  dirty = true;
  updateBar();
}

function selectionHandleAt(pt) {
  const sel = selectedId && shapes.get(selectedId);
  if (!sel) return null;
  const b = getBBox(sel);
  const pad = 8 / camera.z;
  const r = 16 / camera.z;
  const corners = {
    tl: { x: b.x - pad, y: b.y - pad },
    tr: { x: b.x + b.w + pad, y: b.y - pad },
    bl: { x: b.x - pad, y: b.y + b.h + pad },
    br: { x: b.x + b.w + pad, y: b.y + b.h + pad },
  };
  for (const [k, c] of Object.entries(corners)) {
    if (Math.hypot(pt.x - c.x, pt.y - c.y) < r) return { corner: k, corners };
  }
  return null;
}

function scaleShape(orig, anchor, s) {
  const out = snap(orig);
  const sc = (v, a) => a + (v - a) * s;
  if (out.type === "stroke") {
    out.pts = orig.pts.map(([x, y, w]) => [sc(x, anchor.x), sc(y, anchor.y), w * s]);
  } else if (["image", "button", "slider", "field", "link", "zone", "card", "choice", "toggle", "embed", "geo"].includes(out.type)) {
    out.x = sc(orig.x, anchor.x);
    out.y = sc(orig.y, anchor.y);
    out.w = orig.w * s;
    out.h = orig.h * s;
    if (out.type === "geo") out.strokeW = (orig.strokeW || 2) * s;
  } else if (out.type === "text") {
    out.x = sc(orig.x, anchor.x);
    out.y = sc(orig.y, anchor.y);
    out.size = Math.max(4, orig.size * s);
  }
  return out;
}

function translateShape(orig, dx, dy) {
  const out = snap(orig);
  if (out.type === "stroke") out.pts = orig.pts.map(([x, y, w]) => [x + dx, y + dy, w]);
  else { out.x = orig.x + dx; out.y = orig.y + dy; }
  return out;
}

// ============================== input ==============================

const pointers = new Map(); // pointerId -> {x, y, type}
let penSeen = false;
let penActive = false; // pen is currently touching the canvas
let lastPenUp = 0;
let gesture = null; // active gesture object
let lastTap = { t: 0, x: 0, y: 0 };

// two brush personalities: "marker" (steady, mild pressure) and "ink"
// (fountain pen — hairlines at light pressure, swells when you lean in,
// thins with speed, smoothed for the flowy look)
let brushStyle = "marker"; // set from prefs after they load
const inkState = { w: 0, t: 0, x: 0, y: 0 };

function brushReset(ev) {
  inkState.w = 0;
  inkState.t = ev.timeStamp || performance.now();
  inkState.x = ev.clientX;
  inkState.y = ev.clientY;
}

function brushWidth(ev) {
  const p = ev.pressure > 0 ? ev.pressure : 0.5;
  if (brushStyle === "ink") {
    const now = ev.timeStamp || performance.now();
    const dt = Math.max(1, now - inkState.t);
    const speed = Math.hypot(ev.clientX - inkState.x, ev.clientY - inkState.y) / dt;
    inkState.t = now;
    inkState.x = ev.clientX;
    inkState.y = ev.clientY;
    const pressureCurve = Math.pow(p, 1.6);
    const speedFactor = Math.max(0.45, Math.min(1.15, 1.15 - speed * 0.35));
    const target = sizePx * (0.12 + pressureCurve * 1.8) * speedFactor;
    inkState.w = inkState.w ? inkState.w + (target - inkState.w) * 0.3 : target;
    return inkState.w / camera.z;
  }
  return (sizePx * (0.4 + p * 1.2)) / camera.z;
}

const textSizePx = () => Math.min(80, Math.max(14, sizePx * 3.5));

// Real-device telemetry: iPad fingertips report 42-83px contact patches, so
// size only identifies truly huge contacts as palms. Regular touch draws;
// palm-between-letters is handled by a short post-pen quiet window instead.
const isPalm = (e) => Math.max(e.width || 0, e.height || 0) >= 90;
const PEN_QUIET_MS = 700; // after pen lifts, touch may navigate but not draw

function allowedForTool(e) {
  if (e.pointerType === "pen") { penSeen = true; return true; }
  if (e.pointerType === "touch") return !penActive && !isPalm(e);
  return true;
}

canvas.addEventListener("pointerdown", (e) => {
  diag("down", e, { p: +e.pressure.toFixed(2) });
  e.preventDefault();
  // dialogs behave like toolbars: NOTHING reaches the canvas while one is up
  if (document.getElementById("modalOverlay").classList.contains("open")) {
    diag("drop", e, { why: "modal-open" });
    return;
  }
  if (e.pointerType === "mouse") {
    try { canvas.setPointerCapture(e.pointerId); } catch {}
  }
  if (e.pointerType === "pen") {
    penSeen = true;
    penActive = true;
  }

  // Palm rejection: contacts are judged by SIZE, not history. Only two
  // things silence a touch contact: the pen being physically down, or a
  // palm-sized contact patch.
  if (e.pointerType === "touch") {
    if (penActive) {
      diag("drop", e, { why: "pen-is-down" });
      return;
    }
    if (isPalm(e)) {
      diag("drop", e, { why: "palm-size" });
      return;
    }
  }

  commitTextEditor();
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });

  // two-finger touch => pinch/pan navigation
  if (e.pointerType === "touch" && countTouches() === 2) {
    if (gesture) {
      if (gesture.cancelOnPinch) cancelGesture();
      else {
        diag("drop", e, { why: "second-touch-during-gesture" });
        return; // never steal a pen/mouse gesture
      }
    }
    const [a, b] = touchPoints();
    const dist = Math.hypot(a.x - b.x, a.y - b.y);
    const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    // starts un-armed: a resting palm doesn't move, so it never navigates
    gesture = { type: "pinch", armed: false, startDist: dist, startMid: mid, prevDist: dist, prevMid: mid };
    diag("pinch-start", e);
    return;
  }
  if (gesture) {
    if (e.pointerType === "pen") {
      // The pen is NEVER blocked. A stale gesture (missed pointerup, palm
      // pinch, etc.) gets finalized on the spot and the new stroke starts.
      diag("pen-preempt", e, { was: gesture.type });
      if (gesture.type === "pinch") gesture = null;
      else finalizeGesture();
    } else {
      diag("drop", e, { why: "gesture-active-" + gesture.type });
      return;
    }
  }
  if (!allowedForTool(e)) {
    diag("drop", e, { why: "tool-not-allowed" });
    return;
  }

  const world = toWorld(e.clientX, e.clientY);

  // Interactive shapes work with any inking/nav tool (select still moves
  // them) — and they stay tappable even inside the post-pen quiet window,
  // so "write then immediately tap Submit with a finger" always works.
  if (tool !== "select" && tool !== "erase") {
    const hb = hitShape(world, 0);
    if (hb && ["button", "link", "field", "choice", "toggle"].includes(hb.type)) {
      gesture = { type: "press", pointerId: e.pointerId, shape: hb, cancelOnPinch: e.pointerType === "touch" };
      if (hb.type === "button") pressedButtonId = hb.id;
      dirty = true;
      return;
    }
    if (hb && hb.type === "slider") {
      gesture = {
        type: "slide", pointerId: e.pointerId, shape: hb,
        before: snap(hb), lastSync: 0, cancelOnPinch: e.pointerType === "touch",
      };
      setSliderValue(hb, world.x);
      return;
    }
  }

  // single touch right after the pen lifted = almost always the resting palm
  // between letters. It may become a pinch partner but must not ink.
  if (e.pointerType === "touch" && performance.now() - lastPenUp < PEN_QUIET_MS) {
    diag("drop", e, { why: "pen-quiet-window" });
    return;
  }

  if (tool === "shape") {
    const shape = {
      id: uid(), type: "geo", z: zCounter++, geo: geoKind,
      x: world.x, y: world.y, w: 0, h: 0,
      color, fill: geoFill ? color : null,
      strokeW: Math.max(1.5, sizePx * 0.6) / camera.z,
    };
    shapes.set(shape.id, shape);
    gesture = {
      type: "geo", pointerId: e.pointerId, shape, start: world,
      lastSync: 0, cancelOnPinch: e.pointerType === "touch",
    };
    dirty = true;
    return;
  }

  if (tool === "draw") {
    brushReset(e);
    const shape = {
      id: uid(), type: "stroke", z: zCounter++,
      color, pts: [[world.x, world.y, brushWidth(e)]],
    };
    shapes.set(shape.id, shape);
    paintSegments(shape, 0); // ink appears immediately, no full repaint
    gesture = {
      type: "draw", pointerId: e.pointerId, shape, drawnUpTo: 1,
      lastSync: 0, cancelOnPinch: e.pointerType === "touch",
    };
    diag("stroke-start", e);
  } else if (tool === "erase") {
    gesture = { type: "erase", pointerId: e.pointerId, prev: world, entries: [], cancelOnPinch: e.pointerType === "touch" };
    eraseAt(world, world, gesture);
  } else if (tool === "pan") {
    gesture = { type: "pan", pointerId: e.pointerId, prev: { x: e.clientX, y: e.clientY }, cancelOnPinch: e.pointerType === "touch" };
  } else if (tool === "text") {
    gesture = { type: "textTap", pointerId: e.pointerId, start: world, cancelOnPinch: e.pointerType === "touch" };
  } else if (tool === "select") {
    const handle = selectionHandleAt(world);
    if (handle) {
      const sel = shapes.get(selectedId);
      const anchorKey = { tl: "br", tr: "bl", bl: "tr", br: "tl" }[handle.corner];
      gesture = {
        type: "scale", pointerId: e.pointerId, orig: snap(sel),
        anchor: handle.corners[anchorKey], startCorner: handle.corners[handle.corner],
        lastSync: 0,
      };
      return;
    }
    const hit = hitShape(world, 6 / camera.z, { includeZones: true });
    if (hit) {
      setSelected(hit.id);
      gesture = {
        type: "move", pointerId: e.pointerId, orig: snap(hit),
        start: world, moved: false, lastSync: 0,
      };
    } else {
      setSelected(null);
      gesture = { type: "pan", pointerId: e.pointerId, prev: { x: e.clientX, y: e.clientY }, cancelOnPinch: e.pointerType === "touch" };
    }
  }
});

canvas.addEventListener("pointermove", (e) => {
  const p = pointers.get(e.pointerId);
  if (p) { p.x = e.clientX; p.y = e.clientY; }
  if (!gesture) return;

  if (gesture.type === "pinch") {
    if (countTouches() < 2) return;
    const [a, b] = touchPoints();
    const dist = Math.hypot(a.x - b.x, a.y - b.y);
    const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    if (!gesture.armed) {
      if (
        Math.abs(dist - gesture.startDist) > 12 ||
        Math.hypot(mid.x - gesture.startMid.x, mid.y - gesture.startMid.y) > 12
      ) {
        gesture.armed = true;
        gesture.prevDist = dist;
        gesture.prevMid = mid;
      }
      return;
    }
    if (gesture.prevDist > 0 && dist > 0) zoomAt(mid.x, mid.y, dist / gesture.prevDist);
    camera.x -= (mid.x - gesture.prevMid.x) / camera.z;
    camera.y -= (mid.y - gesture.prevMid.y) / camera.z;
    gesture.prevDist = dist;
    gesture.prevMid = mid;
    dirty = true;
    return;
  }

  if (gesture.pointerId !== e.pointerId) return;
  const world = toWorld(e.clientX, e.clientY);

  if (gesture.type === "draw") {
    // a palm sometimes reports width 0 at pointerdown and its true size on
    // the first move — evict it and erase the stray ink
    if (e.pointerType === "touch" && isPalm(e)) {
      diag("palm-evict", e);
      cancelGesture();
      return;
    }
    const coalesced = e.getCoalescedEvents ? e.getCoalescedEvents() : [];
    for (const ev of coalesced.length ? coalesced : [e]) {
      const w = toWorld(ev.clientX, ev.clientY);
      gesture.shape.pts.push([w.x, w.y, brushWidth(ev)]);
    }
    if (dirty) {
      // a full repaint is queued anyway; it will include the whole stroke
      gesture.drawnUpTo = gesture.shape.pts.length;
    } else {
      paintSegments(gesture.shape, gesture.drawnUpTo - 1);
      gesture.drawnUpTo = gesture.shape.pts.length;
    }
    const now = performance.now();
    if (now - gesture.lastSync > 140) {
      gesture.lastSync = now;
      sendOps([{ op: "put", shape: gesture.shape }]);
    }
  } else if (gesture.type === "erase") {
    eraseAt(gesture.prev, world, gesture);
    gesture.prev = world;
  } else if (gesture.type === "geo") {
    const live = gesture.shape;
    live.w = world.x - gesture.start.x;
    live.h = world.y - gesture.start.y;
    dirty = true;
    throttledSync(gesture, live);
  } else if (gesture.type === "slide") {
    setSliderValue(shapes.get(gesture.shape.id) || gesture.shape, world.x);
    throttledSync(gesture, shapes.get(gesture.shape.id));
  } else if (gesture.type === "pan") {
    camera.x -= (e.clientX - gesture.prev.x) / camera.z;
    camera.y -= (e.clientY - gesture.prev.y) / camera.z;
    gesture.prev = { x: e.clientX, y: e.clientY };
    dirty = true;
  } else if (gesture.type === "move") {
    const dx = world.x - gesture.start.x, dy = world.y - gesture.start.y;
    if (Math.hypot(dx * camera.z, dy * camera.z) > 3) gesture.moved = true;
    if (gesture.moved) {
      const moved = translateShape(gesture.orig, dx, dy);
      putShape(moved, { broadcast: false });
      throttledSync(gesture, moved);
    }
  } else if (gesture.type === "scale") {
    const a = gesture.anchor;
    const d0 = Math.hypot(gesture.startCorner.x - a.x, gesture.startCorner.y - a.y);
    const d1 = Math.hypot(world.x - a.x, world.y - a.y);
    if (d0 > 0) {
      const scaled = scaleShape(gesture.orig, a, Math.max(0.05, d1 / d0));
      putShape(scaled, { broadcast: false });
      throttledSync(gesture, scaled);
    }
  }
});

function throttledSync(g, shape) {
  const now = performance.now();
  if (now - (g.lastSync || 0) > 140) {
    g.lastSync = now;
    sendOps([{ op: "put", shape }]);
  }
}

function endGesture(e) {
  diag("up", e);
  if (e.pointerType === "pen") {
    penActive = false;
    lastPenUp = performance.now();
  }
  pointers.delete(e.pointerId);
  if (!gesture) return;

  if (gesture.type === "pinch") {
    if (countTouches() < 2) gesture = null;
    return;
  }
  if (gesture.pointerId !== e.pointerId) return;
  const g = gesture;
  gesture = null;

  if (g.type === "draw") {
    sendOps([{ op: "put", shape: g.shape }]);
    pushUndo([{ id: g.shape.id, before: null, after: snap(g.shape) }]);
  } else if (g.type === "geo") {
    const s = g.shape;
    if (Math.abs(s.w) < 4 / camera.z && Math.abs(s.h) < 4 / camera.z) {
      shapes.delete(s.id); // a tap, not a shape
      dirty = true;
    } else {
      if (s.geo === "rect" || s.geo === "ellipse") {
        // normalize negative drags
        if (s.w < 0) { s.x += s.w; s.w = -s.w; }
        if (s.h < 0) { s.y += s.h; s.h = -s.h; }
      }
      sendOps([{ op: "put", shape: s }]);
      pushUndo([{ id: s.id, before: null, after: snap(s) }]);
      dirty = true;
    }
  } else if (g.type === "erase") {
    pushUndo(g.entries);
  } else if (g.type === "move") {
    if (g.moved) {
      const after = shapes.get(g.orig.id);
      sendOps([{ op: "put", shape: after }]);
      pushUndo([{ id: g.orig.id, before: g.orig, after: snap(after) }]);
    } else {
      // tap on shape: maybe double-tap to edit text
      handleTap(e, g.orig);
    }
  } else if (g.type === "scale") {
    const after = shapes.get(g.orig.id);
    sendOps([{ op: "put", shape: after }]);
    pushUndo([{ id: g.orig.id, before: g.orig, after: snap(after) }]);
  } else if (g.type === "textTap") {
    const hit = hitShape(g.start, 6 / camera.z);
    if (hit && hit.type === "text") openTextEditor(hit.id);
    else openTextEditor(null, g.start);
  } else if (g.type === "press") {
    pressedButtonId = null;
    dirty = true;
    const world = toWorld(e.clientX, e.clientY);
    const b = getBBox(g.shape);
    const inside =
      world.x >= b.x && world.x <= b.x + b.w && world.y >= b.y && world.y <= b.y + b.h;
    if (inside) {
      if (g.shape.type === "button") {
        if (g.shape.action === "clear-zone") {
          clearZoneArea(g.shape);
        } else {
          sendRaw({ t: "event", kind: "button", shapeId: g.shape.id, label: g.shape.label || "" });
          toast(`Sent: ${g.shape.label || "button"}`);
        }
      } else if (g.shape.type === "link") {
        window.open(g.shape.url, "_blank");
      } else if (g.shape.type === "field") {
        openFieldEditor(g.shape.id);
      } else if (g.shape.type === "choice") {
        const live = shapes.get(g.shape.id) || g.shape;
        const { n, gap, py, ph, pw } = choicePills(live);
        if (world.y >= py && world.y <= py + ph) {
          const idx = Math.floor((world.x - live.x) / (pw + gap));
          if (idx >= 0 && idx < n) {
            const before = snap(live);
            const after = { ...live, value: live.options[idx] };
            putShape(after);
            pushUndo([{ id: after.id, before, after: snap(after) }]);
            sendRaw({ t: "event", kind: "choice", shapeId: after.id, label: after.label || "", value: after.value });
            toast(`${after.label || "Choice"}: ${after.value}`);
          }
        }
      } else if (g.shape.type === "toggle") {
        const live = shapes.get(g.shape.id) || g.shape;
        const before = snap(live);
        const after = { ...live, value: !live.value };
        putShape(after);
        pushUndo([{ id: after.id, before, after: snap(after) }]);
        sendRaw({ t: "event", kind: "toggle", shapeId: after.id, label: after.label || "", value: after.value });
        toast(`${after.label || "Toggle"}: ${after.value ? "on" : "off"}`);
      }
    }
  } else if (g.type === "slide") {
    const after = shapes.get(g.shape.id);
    if (after) {
      sendOps([{ op: "put", shape: after }]);
      pushUndo([{ id: after.id, before: g.before, after: snap(after) }]);
      sendRaw({
        t: "event", kind: "slider", shapeId: after.id,
        label: after.label || "", value: after.value,
      });
      toast(`${after.label || "Slider"}: ${after.value}`);
    }
  }
}

// "Clear area" buttons wipe user content (ink/text/images) inside a target
// zone, leaving all dashboard chrome intact. Undoable.
// A shape is only cleared when it lives MOSTLY inside the zone (>=60% of its
// area) — a board-wide skin background that merely overlaps the zone is
// untouchable, as is anything marked chrome:'skin'.
function clearZoneArea(btn) {
  const zone = btn.zoneId && shapes.get(btn.zoneId);
  if (!zone) return;
  const zb = getBBox(zone);
  const entries = [];
  const ops = [];
  for (const s of [...shapes.values()]) {
    if (!["stroke", "text", "image"].includes(s.type)) continue;
    if (s.chrome === "skin") continue;
    const b = getBBox(s);
    const ix = Math.max(0, Math.min(b.x + b.w, zb.x + zb.w) - Math.max(b.x, zb.x));
    const iy = Math.max(0, Math.min(b.y + b.h, zb.y + zb.h) - Math.max(b.y, zb.y));
    const containment = (ix * iy) / Math.max(b.w * b.h, 1e-6);
    if (containment < 0.6) continue;
    entries.push({ id: s.id, before: snap(s), after: null });
    ops.push({ op: "del", id: s.id });
    shapes.delete(s.id);
    if (selectedId === s.id) setSelected(null);
  }
  if (!ops.length) {
    toast("Nothing to clear");
    return;
  }
  sendOps(ops);
  pushUndo(entries);
  dirty = true;
  toast(`Cleared ${ops.length} item${ops.length > 1 ? "s" : ""}`);
}

function setSliderValue(s, wx) {
  const pad = s.h * 0.22;
  const t = Math.min(1, Math.max(0, (wx - (s.x + pad)) / (s.w - pad * 2 || 1)));
  const min = s.min ?? 0, max = s.max ?? 100;
  const v = Math.round(min + t * (max - min));
  if (v !== s.value) {
    s.value = v;
    shapes.set(s.id, s);
    dirty = true;
  }
}
canvas.addEventListener("pointerup", endGesture);
canvas.addEventListener("pointercancel", (e) => {
  diag("cancel", e);
  if (e.pointerType === "pen") {
    penActive = false;
    lastPenUp = performance.now();
  }
  pointers.delete(e.pointerId);
  if (!gesture) return;
  if (gesture.type === "pinch") {
    if (countTouches() < 2) gesture = null;
    return;
  }
  // iOS fires pointercancel mid-stroke for system gesture heuristics.
  // Never throw the user's ink away — commit what was drawn.
  if (gesture.pointerId === e.pointerId) finalizeGesture();
});

// commit whatever gesture is in flight as if it ended normally
function finalizeGesture() {
  if (!gesture) return;
  const g = gesture;
  gesture = null;
  if (g.type === "press") {
    pressedButtonId = null;
    dirty = true;
    return;
  }
  if (g.type === "slide") {
    const after = shapes.get(g.shape.id);
    if (after) {
      sendOps([{ op: "put", shape: after }]);
      pushUndo([{ id: after.id, before: g.before, after: snap(after) }]);
    }
    return;
  }
  if (g.type === "draw" || g.type === "geo") {
    sendOps([{ op: "put", shape: g.shape }]);
    pushUndo([{ id: g.shape.id, before: null, after: snap(g.shape) }]);
  } else if (g.type === "erase") {
    pushUndo(g.entries);
  } else if ((g.type === "move" && g.moved) || g.type === "scale") {
    const after = shapes.get(g.orig.id);
    if (after) {
      sendOps([{ op: "put", shape: after }]);
      pushUndo([{ id: g.orig.id, before: g.orig, after: snap(after) }]);
    }
  }
}

// discard an accidental gesture (e.g. one-finger ink replaced by two-finger pinch)
function cancelGesture() {
  if (!gesture) return;
  if (gesture.type === "draw" || gesture.type === "geo") delShape(gesture.shape.id);
  if (gesture.type === "move" || gesture.type === "scale") {
    putShape(gesture.orig); // restore
  }
  gesture = null;
}

function handleTap(e, shape) {
  const now = performance.now();
  const isDouble =
    now - lastTap.t < 350 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 24;
  lastTap = { t: now, x: e.clientX, y: e.clientY };
  if (isDouble && shape.type === "text") openTextEditor(shape.id);
}

const countTouches = () => [...pointers.values()].filter((p) => p.type === "touch").length;
const touchPoints = () => [...pointers.values()].filter((p) => p.type === "touch");

function eraseAt(from, to, g) {
  const pad = 10 / camera.z;
  const steps = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / pad));
  for (let i = 0; i <= steps; i++) {
    const pt = { x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps };
    let hit;
    while ((hit = hitShape(pt, pad))) {
      g.entries.push({ id: hit.id, before: snap(hit), after: null });
      delShape(hit.id);
    }
  }
}

// wheel: plain = pan, ctrl/trackpad-pinch = zoom
canvas.addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    if (e.ctrlKey || e.metaKey) {
      zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * 0.012));
    } else {
      camera.x += e.deltaX / camera.z;
      camera.y += e.deltaY / camera.z;
      dirty = true;
    }
  },
  { passive: false }
);

// block iOS Safari page pinch-zoom
for (const evt of ["gesturestart", "gesturechange", "gestureend"]) {
  document.addEventListener(evt, (e) => e.preventDefault());
}

// Cancel RAW touch events on the canvas. WebKit does not reliably honor
// touch-action:none for Apple Pencil — native gesture recognizers (and
// Scribble's stroke deferral) can claim strokes before the pointer layer
// ever fires. preventDefault on the touch layer is the only reliable veto.
// Also log the touch layer: iOS tags each touch 'stylus' or 'direct', so we
// can see pencil contacts even when their pointer events get swallowed.
canvas.addEventListener(
  "touchstart",
  (e) => {
    e.preventDefault();
    for (const t of e.changedTouches) {
      diag("raw-touch", null, { tt: t.touchType || "?", tid: t.identifier % 1000 });
    }
  },
  { passive: false }
);
canvas.addEventListener("touchmove", (e) => e.preventDefault(), { passive: false });
canvas.addEventListener("touchend", (e) => e.preventDefault(), { passive: false });

// catch pen/touch downs that never reach the canvas (hit-tested elsewhere) —
// if a stroke leaves no other telemetry, this is where it went
document.addEventListener(
  "pointerdown",
  (e) => {
    if (
      e.target !== canvas &&
      (e.pointerType === "pen" || e.pointerType === "touch") &&
      !(e.target.closest && e.target.closest(".panel, #textEditor"))
    ) {
      diag("doc-down", e, { target: e.target.id || e.target.className || e.target.tagName });
    }
  },
  true
);

// ============================== text editor ==============================

const textEditor = document.getElementById("textEditor");
let editorContext = null; // {id or null, world, size, color, before}

function openTextEditor(id, worldPos) {
  commitTextEditor();
  let shape = id ? shapes.get(id) : null;
  const size = shape ? shape.size : textSizePx() / camera.z;
  const world = shape ? { x: shape.x, y: shape.y } : worldPos;
  const col = shape ? shape.color : color;
  editorContext = { id, world, size, color: col, before: snap(shape) };
  editingTextId = id;
  dirty = true;

  const screen = toScreen(world.x, world.y);
  textEditor.value = shape ? shape.text : "";
  textEditor.style.display = "block";
  textEditor.style.left = screen.x - 5 + "px";
  textEditor.style.top = screen.y - 4 + "px";
  textEditor.style.fontSize = size * camera.z + "px";
  textEditor.style.color = ink(col);
  autosizeEditor();
  textEditor.focus();
}

function autosizeEditor() {
  if (editorContext?.fieldId) return; // fields keep their fixed box
  textEditor.style.width = "30px";
  textEditor.style.height = "10px";
  textEditor.style.width = Math.min(textEditor.scrollWidth + 24, window.innerWidth * 0.9) + "px";
  textEditor.style.height = textEditor.scrollHeight + 4 + "px";
}
textEditor.addEventListener("input", autosizeEditor);
textEditor.addEventListener("blur", () => commitTextEditor());
textEditor.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { textEditor.value = editorContext?.before?.text || ""; commitTextEditor(); }
  e.stopPropagation();
});
textEditor.addEventListener("pointerdown", (e) => e.stopPropagation());

// tap-to-type input fields reuse the text editor overlay
function openFieldEditor(id) {
  commitTextEditor();
  const shape = shapes.get(id);
  if (!shape) return;
  editorContext = { fieldId: id, before: snap(shape) };
  editingTextId = id;
  dirty = true;
  const screen = toScreen(shape.x, shape.y);
  textEditor.value = shape.value || "";
  textEditor.style.display = "block";
  textEditor.style.left = screen.x + "px";
  textEditor.style.top = screen.y + "px";
  textEditor.style.width = shape.w * camera.z + "px";
  textEditor.style.height = shape.h * camera.z + "px";
  textEditor.style.fontSize = shape.h * 0.34 * camera.z + "px";
  textEditor.style.color = ink("#1d1d21");
  textEditor.focus();
}

function commitTextEditor() {
  if (!editorContext) return;
  const ecx = editorContext;
  editorContext = null;
  editingTextId = null;
  textEditor.style.display = "none";
  const text = textEditor.value.replace(/\s+$/, "");
  dirty = true;

  if (ecx.fieldId) {
    const shape = shapes.get(ecx.fieldId);
    if (!shape) return;
    const after = { ...shape, value: text };
    putShape(after);
    pushUndo([{ id: shape.id, before: ecx.before, after: snap(after) }]);
    sendRaw({
      t: "event", kind: "field", shapeId: shape.id,
      label: shape.label || "", value: text,
    });
    return;
  }

  if (!text) {
    if (ecx.id) { delShape(ecx.id); pushUndo([{ id: ecx.id, before: ecx.before, after: null }]); }
    return;
  }
  const shape = ecx.id
    ? { ...shapes.get(ecx.id), text }
    : { id: uid(), type: "text", z: zCounter++, x: ecx.world.x, y: ecx.world.y, size: ecx.size, color: ecx.color, text };
  putShape(shape);
  pushUndo([{ id: shape.id, before: ecx.before, after: snap(shape) }]);
}

// ============================== images: picker, paste, drop ==============================

const filePicker = document.getElementById("filePicker");
filePicker.addEventListener("change", () => {
  addFiles([...filePicker.files]);
  filePicker.value = "";
});

async function addFiles(files, worldAt) {
  const images = files.filter((f) => f.type.startsWith("image/"));
  if (!images.length) return;
  let offset = 0;
  for (const file of images) {
    try {
      const ext = (file.type.split("/")[1] || "png").replace("jpeg", "jpg");
      const id = `${uid()}.${ext}`;
      const res = await fetch(`/uploads/${encodeURIComponent(id)}`, { method: "PUT", body: file });
      if (!res.ok) throw new Error(`server said ${res.status}`);
      const src = `/uploads/${encodeURIComponent(id)}`;

      const dims = await imageDims(file);
      const vw = window.innerWidth / camera.z, vh = window.innerHeight / camera.z;
      const maxDim = Math.min(vw, vh) * 0.6;
      const scale = Math.min(1, maxDim / Math.max(dims.w, dims.h));
      const w = dims.w * scale, h = dims.h * scale;
      const center = worldAt || toWorld(window.innerWidth / 2, window.innerHeight / 2);

      const shape = {
        id: uid(), type: "image", z: zCounter++,
        x: center.x - w / 2 + offset, y: center.y - h / 2 + offset, w, h, src,
      };
      offset += 24 / camera.z;
      putShape(shape);
      pushUndo([{ id: shape.id, before: null, after: snap(shape) }]);
      if (tool !== "select") setTool("select");
      setSelected(shape.id);
    } catch (err) {
      toast(`Photo upload failed: ${err.message}`);
    }
  }
}

function imageDims(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { resolve({ w: img.naturalWidth, h: img.naturalHeight }); URL.revokeObjectURL(url); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("couldn't read image")); };
    img.src = url;
  });
}

window.addEventListener("paste", (e) => {
  if (editorContext) return;
  const files = [...(e.clipboardData?.items || [])]
    .filter((i) => i.kind === "file")
    .map((i) => i.getAsFile())
    .filter(Boolean);
  if (files.length) { addFiles(files); return; }
  const text = e.clipboardData?.getData("text/plain");
  if (text) {
    const center = toWorld(window.innerWidth / 2, window.innerHeight / 2);
    const shape = {
      id: uid(), type: "text", z: zCounter++,
      x: center.x, y: center.y, size: textSizePx() / camera.z, color, text,
    };
    putShape(shape);
    pushUndo([{ id: shape.id, before: null, after: snap(shape) }]);
  }
});

window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => {
  e.preventDefault();
  const files = [...(e.dataTransfer?.files || [])];
  if (files.length) addFiles(files, toWorld(e.clientX, e.clientY));
});

// ============================== UI ==============================

const ICONS = {
  select: '<svg viewBox="0 0 24 24"><path d="M5 3l14 9.3-6.2 1L15 20l-2.8 1.2-2.2-6.7L5 18z"/></svg>',
  pan: '<svg viewBox="0 0 24 24"><path d="M12 2v20M2 12h20M12 2l-3 3M12 2l3 3M12 22l-3-3M12 22l3-3M2 12l3-3M2 12l3 3M22 12l-3-3M22 12l-3 3"/></svg>',
  draw: '<svg viewBox="0 0 24 24"><path d="M17 3.5a2.6 2.6 0 1 1 3.7 3.7L7.5 20.4 3 21.5l1.1-4.5z"/></svg>',
  shape: '<svg viewBox="0 0 24 24"><rect x="3.5" y="3.5" width="10.5" height="10.5" rx="1.5"/><circle cx="15.5" cy="15.5" r="5"/></svg>',
  brushMarker: '<svg viewBox="0 0 24 24"><path d="M5 19c3-1 3-4 5-6l5-5 2.5 2.5-5 5c-2 2-5 2-6 5z M14 6l3.5-3.5L21 6l-3.5 3.5z"/></svg>',
  brushInk: '<svg viewBox="0 0 24 24"><path d="M12 3c-2 4-6 7.5-6 11a6 6 0 0 0 12 0c0-3.5-4-7-6-11z"/></svg>',
  geoRect: '<svg viewBox="0 0 24 24"><rect x="4" y="6" width="16" height="12" rx="1.5"/></svg>',
  geoEllipse: '<svg viewBox="0 0 24 24"><ellipse cx="12" cy="12" rx="8.5" ry="6"/></svg>',
  geoLine: '<svg viewBox="0 0 24 24"><path d="M4 20L20 4"/></svg>',
  geoArrow: '<svg viewBox="0 0 24 24"><path d="M4 20L20 4M20 4h-7M20 4v7"/></svg>',
  fillOn: '<svg viewBox="0 0 24 24"><rect x="5" y="5" width="14" height="14" rx="2" fill="currentColor" stroke="none"/></svg>',
  fillOff: '<svg viewBox="0 0 24 24"><rect x="5" y="5" width="14" height="14" rx="2"/></svg>',
  erase: '<svg viewBox="0 0 24 24"><path d="M7 20.5l-3.9-3.9a1.4 1.4 0 0 1 0-2L13.4 4.3a2 2 0 0 1 2.8 0l3.6 3.6a2 2 0 0 1 0 2.8l-9.9 9.8zM21 20.5H7M5.5 12l6 6"/></svg>',
  text: '<svg viewBox="0 0 24 24"><path d="M5 7V4h14v3M12 4v16M9 20h6"/></svg>',
  photo: '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.8" cy="9.5" r="1.6"/><path d="M3 17l5.2-5.2 4 4L15 13l6 5.5"/></svg>',
  undo: '<svg viewBox="0 0 24 24"><path d="M4 8h10a6 6 0 1 1 0 12h-4M4 8l4-4M4 8l4 4"/></svg>',
  redo: '<svg viewBox="0 0 24 24"><path d="M20 8H10a6 6 0 1 0 0 12h4M20 8l-4-4M20 8l-4 4"/></svg>',
  trash: '<svg viewBox="0 0 24 24"><path d="M4 7h16M9.5 7V4.5h5V7M6.5 7l1 13.5h9l1-13.5M10 11v6M14 11v6"/></svg>',
  dup: '<svg viewBox="0 0 24 24"><rect x="8.5" y="8.5" width="12" height="12" rx="2"/><path d="M15.5 8.5V5.5a2 2 0 0 0-2-2h-8a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h3"/></svg>',
  zoomOut: '<svg viewBox="0 0 24 24"><path d="M5 12h14"/></svg>',
  zoomIn: '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
  fit: '<svg viewBox="0 0 24 24"><path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5"/></svg>',
  hand: '<svg viewBox="0 0 24 24"><path d="M4 7h12M12 3l4 4-4 4M20 17H8M12 13l-4 4 4 4"/></svg>',
  theme: '<svg viewBox="0 0 24 24"><path d="M20.6 14.7A8.7 8.7 0 0 1 9.3 3.4a8.7 8.7 0 1 0 11.3 11.3z"/></svg>',
};

const dock = document.getElementById("dock");
const stylePanel = document.getElementById("stylePanel");
const bottomBar = document.getElementById("bottomBar");
const toastEl = document.getElementById("toast");

// prefs load early — colors, sizes, layout, and the tree all persist here
const PREFS_KEY = "sketchpad-ui-v3";
let prefs = { handed: "right", panels: {} };
try { prefs = { ...prefs, ...JSON.parse(localStorage.getItem(PREFS_KEY) || "{}") }; } catch {}
const savePrefs = () => localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));

function mkBtn(icon, title, onClick, id) {
  const b = document.createElement("button");
  b.className = "btn";
  b.innerHTML = ICONS[icon] || icon;
  b.title = title;
  if (id) b.id = id;
  b.addEventListener("click", onClick);
  return b;
}

// --- tool dock ---
const TOOLS = [
  ["select", "Select (V)"],
  ["pan", "Pan (P)"],
  ["draw", "Draw (D)"],
  ["shape", "Shapes (R)"],
  ["erase", "Eraser (E)"],
  ["text", "Text (T)"],
];
const toolBtns = {};
for (const [t, title] of TOOLS) {
  toolBtns[t] = mkBtn(t === "erase" ? "erase" : t, title, () => setTool(t));
  dock.appendChild(toolBtns[t]);
}

function setTool(t) {
  tool = t;
  if (t !== "select") setSelected(null);
  for (const [k, b] of Object.entries(toolBtns)) b.classList.toggle("active", k === tool);
  canvas.style.cursor = { select: "default", pan: "grab", draw: "crosshair", shape: "crosshair", erase: "cell", text: "text" }[t];
  // embeds swallow pointers only when navigating/selecting; ink passes over them
  embedLayer.classList.toggle("interactive", t === "select" || t === "pan");
  if (typeof renderOptionsUI === "function") renderOptionsUI();
}

// --- style panel: contextual tool options (brush style / shape kind / fill) ---
const optionsSection = document.getElementById("optionsSection");
brushStyle = prefs.brushStyle || "marker";
let geoKind = prefs.geoKind || "rect";
let geoFill = !!prefs.geoFill;

function optBtn(icon, title, active, onClick) {
  const b = document.createElement("button");
  b.className = "sizebtn" + (active ? " active" : "");
  b.innerHTML = `<svg viewBox="0 0 24 24" style="width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round">${ICONS[icon].replace(/<\/?svg[^>]*>/g, "")}</svg>`;
  b.title = title;
  b.addEventListener("click", onClick);
  return b;
}

function renderOptionsUI() {
  optionsSection.innerHTML = "";
  if (tool === "draw") {
    optionsSection.append(
      optBtn("brushMarker", "Marker — steady line", brushStyle === "marker", () => {
        brushStyle = "marker";
        prefs.brushStyle = brushStyle;
        savePrefs();
        renderOptionsUI();
      }),
      optBtn("brushInk", "Ink — pressure & speed dynamics, great for writing", brushStyle === "ink", () => {
        brushStyle = "ink";
        prefs.brushStyle = brushStyle;
        savePrefs();
        renderOptionsUI();
      })
    );
  } else if (tool === "shape") {
    for (const [k, icon, title] of [
      ["rect", "geoRect", "Rectangle"],
      ["ellipse", "geoEllipse", "Ellipse"],
      ["line", "geoLine", "Line"],
      ["arrow", "geoArrow", "Arrow"],
    ]) {
      optionsSection.append(
        optBtn(icon, title, geoKind === k, () => {
          geoKind = k;
          prefs.geoKind = k;
          savePrefs();
          renderOptionsUI();
        })
      );
    }
    optionsSection.append(
      optBtn(geoFill ? "fillOn" : "fillOff", geoFill ? "Filled" : "Outline", geoFill, () => {
        geoFill = !geoFill;
        prefs.geoFill = geoFill;
        savePrefs();
        renderOptionsUI();
      })
    );
  }
}
renderOptionsUI();

// --- style panel: colors ---
const colorSection = document.getElementById("colorSection");
const recentSection = document.getElementById("recentSection");
const sizeSection = document.getElementById("sizeSection");

let swatches = Array.isArray(prefs.swatches) && prefs.swatches.length === 6 ? [...prefs.swatches] : [...COLORS];
let recents = Array.isArray(prefs.recents) ? [...prefs.recents] : [];

// modal-based picker: iOS only opens the native color wheel from a real,
// visible input the user taps themselves
function pickColor(initial) {
  return showModal({ title: "Pick a color", color: initial || "#1a6ee0", okLabel: "Use" });
}

function setColor(c) {
  color = c;
  recents = [c, ...recents.filter((x) => x !== c)].slice(0, 6);
  prefs.recents = recents;
  savePrefs();
  renderColorUI();
  applyStyleToSelection();
}

// tap = use, hold = redefine that swatch to any color
function wireSwatchPress(el, onTap, onHold) {
  let timer = null;
  let held = false;
  el.addEventListener("pointerdown", () => {
    held = false;
    timer = setTimeout(async () => {
      held = true;
      if (onHold) await onHold();
    }, 500);
  });
  const cancel = () => clearTimeout(timer);
  el.addEventListener("pointerup", cancel);
  el.addEventListener("pointerleave", cancel);
  el.addEventListener("pointercancel", cancel);
  el.addEventListener("click", () => {
    if (!held) onTap();
  });
  el.addEventListener("contextmenu", (e) => e.preventDefault());
}

function renderColorUI() {
  colorSection.innerHTML = "";
  swatches.forEach((c, i) => {
    const el = document.createElement("div");
    el.className = "swatch" + (c === color ? " active" : "");
    el.style.background = c;
    el.title = "Tap to use, hold to change";
    wireSwatchPress(
      el,
      () => setColor(swatches[i]),
      async () => {
        const picked = await pickColor(swatches[i]);
        if (!picked) return;
        swatches[i] = picked;
        prefs.swatches = swatches;
        savePrefs();
        setColor(picked);
      }
    );
    colorSection.appendChild(el);
  });
  const add = document.createElement("div");
  add.className = "swatch customAdd";
  add.textContent = "+";
  add.title = "Pick any color";
  add.addEventListener("click", async () => {
    const picked = await pickColor(color);
    if (picked) setColor(picked);
  });
  colorSection.appendChild(add);

  recentSection.innerHTML = "";
  for (const c of recents) {
    const el = document.createElement("div");
    el.className = "swatch small" + (c === color ? " active" : "");
    el.style.background = c;
    el.addEventListener("click", () => setColor(c));
    recentSection.appendChild(el);
  }
}
renderColorUI();

// --- style panel: sizes (presets + drag-to-size) ---
let sizePx = typeof prefs.sizePx === "number" ? prefs.sizePx : SIZES.M;
const sizeCustom = document.createElement("button");
sizeCustom.className = "sizebtn";
sizeCustom.id = "sizeCustom";
sizeCustom.title = "Drag up/down for any size";
const sizeDot = document.createElement("div");
sizeDot.className = "dot";
const sizeNum = document.createElement("span");
sizeNum.className = "sizeNum";
sizeCustom.append(sizeDot, sizeNum);
const sizeReadout = document.getElementById("sizeReadout");

const presetBtns = [];
for (const k of Object.keys(SIZES)) {
  const el = document.createElement("button");
  el.className = "sizebtn";
  el.textContent = k;
  el.addEventListener("click", () => {
    sizePx = SIZES[k];
    prefs.sizePx = sizePx;
    savePrefs();
    updateSizeUI();
  });
  presetBtns.push([k, el]);
  sizeSection.appendChild(el);
}
sizeSection.appendChild(sizeCustom);

function updateSizeUI() {
  for (const [k, el] of presetBtns) el.classList.toggle("active", SIZES[k] === Math.round(sizePx));
  const d = Math.max(3, Math.min(22, sizePx));
  sizeDot.style.width = d + "px";
  sizeDot.style.height = d + "px";
  sizeNum.textContent = Math.round(sizePx);
  sizeCustom.classList.toggle("active", !Object.values(SIZES).includes(Math.round(sizePx)));
  sizeCustom.title = `${Math.round(sizePx)}px — drag up/down`;
}
updateSizeUI();

sizeCustom.addEventListener("pointerdown", (e) => {
  e.preventDefault();
  try { sizeCustom.setPointerCapture(e.pointerId); } catch {}
  const startY = e.clientY;
  const startSize = sizePx;
  const presets = Object.values(SIZES);
  const r = sizeCustom.getBoundingClientRect();
  sizeReadout.style.left = r.left + r.width / 2 - 30 + "px";
  sizeReadout.style.top = r.top - 48 + "px";
  sizeReadout.style.display = "block";
  sizeReadout.textContent = `${Math.round(sizePx)} px`;
  const move = (ev) => {
    let next = Math.max(1, Math.min(48, startSize + (startY - ev.clientY) * 0.25));
    // detents: snap onto S/M/L/XL with a stronger bump
    for (const v of presets) {
      if (Math.abs(next - v) < 1.1) {
        if (Math.round(sizePx) !== v) haptic(2);
        next = v;
      }
    }
    if (Math.round(next) !== Math.round(sizePx)) haptic(1); // tick per step
    sizePx = next;
    sizeReadout.textContent = `${Math.round(sizePx)} px`;
    updateSizeUI();
  };
  const up = () => {
    sizeCustom.removeEventListener("pointermove", move);
    sizeCustom.removeEventListener("pointerup", up);
    sizeReadout.style.display = "none";
    prefs.sizePx = sizePx;
    savePrefs();
  };
  sizeCustom.addEventListener("pointermove", move);
  sizeCustom.addEventListener("pointerup", up);
});

function applyStyleToSelection() {
  const sel = selectedId && shapes.get(selectedId);
  if (!sel || !("color" in sel)) return;
  const before = snap(sel);
  const after = { ...sel, color };
  if (sel.type === "geo" && sel.fill) after.fill = color; // filled shapes refill
  putShape(after);
  pushUndo([{ id: sel.id, before, after: snap(after) }]);
}

// --- bottom bar ---
const zoomLabel = document.createElement("div");
zoomLabel.id = "zoomLabel";
zoomLabel.title = "Reset zoom";
zoomLabel.addEventListener("click", () => {
  camera.z = 1; dirty = true; updateZoomLabel();
});

const status = document.createElement("div");
status.id = "status";
status.innerHTML = '<div id="statusDot"></div><span id="statusText"></span>';

const sep = () => {
  const d = document.createElement("div");
  d.className = "barsep";
  return d;
};

const undoBtn = mkBtn("undo", "Undo", undo);
const redoBtn = mkBtn("redo", "Redo", redo);
const delBtn = mkBtn("trash", "Delete selection", deleteSelection);
const dupBtn = mkBtn("dup", "Duplicate selection", duplicateSelection);
const photoBtn = mkBtn("photo", "Add photo", () => filePicker.click());
const clearBtn = mkBtn(
  '<span style="font-size:13px;font-weight:700;padding:0 2px">Clear</span>',
  "Clear canvas",
  clearCanvas
);
clearBtn.style.width = "auto";
clearBtn.style.padding = "0 10px";
const handBtn = mkBtn("hand", "Swap left/right-handed layout", toggleHanded);
const themeBtn = mkBtn("theme", "Toggle dark mode", toggleTheme);

function applyTheme() {
  document.body.classList.toggle("dark", theme === "dark");
  themeBtn.classList.toggle("active", theme === "dark");
  dirty = true;
}

function toggleTheme() {
  theme = theme === "dark" ? "light" : "dark";
  prefs.theme = theme;
  savePrefs();
  applyTheme();
}

bottomBar.append(
  mkBtn("zoomOut", "Zoom out", () => zoomAt(innerWidth / 2, innerHeight / 2, 1 / 1.25)),
  zoomLabel,
  mkBtn("zoomIn", "Zoom in", () => zoomAt(innerWidth / 2, innerHeight / 2, 1.25)),
  mkBtn("fit", "Zoom to fit", zoomToFit),
  sep(),
  undoBtn, redoBtn,
  sep(),
  photoBtn, dupBtn, delBtn, clearBtn,
  sep(),
  themeBtn, handBtn,
  status
);

function updateZoomLabel() {
  const pct = camera.z * 100;
  zoomLabel.textContent =
    pct >= 10 ? Math.round(pct) + "%" : pct.toPrecision(2).replace(/\.?0+$/, "") + "%";
}
updateZoomLabel();

function updateBar() {
  undoBtn.disabled = !undoStack.length;
  redoBtn.disabled = !redoStack.length;
  delBtn.disabled = !selectedId;
  dupBtn.disabled = !selectedId;
}
updateBar();

function deleteSelection() {
  const sel = selectedId && shapes.get(selectedId);
  if (!sel) return;
  const before = snap(sel);
  delShape(sel.id);
  pushUndo([{ id: sel.id, before, after: null }]);
}

function duplicateSelection() {
  const sel = selectedId && shapes.get(selectedId);
  if (!sel) return;
  const copy = translateShape(sel, 24 / camera.z, 24 / camera.z);
  copy.id = uid();
  copy.z = zCounter++;
  putShape(copy);
  pushUndo([{ id: copy.id, before: null, after: snap(copy) }]);
  setSelected(copy.id);
}

async function clearCanvas() {
  if (!shapes.size) return;
  const ok = await showModal({ title: "Clear the whole board for everyone?", okLabel: "Clear" });
  if (!ok) return;
  const entries = [];
  const ops = [];
  for (const s of shapes.values()) {
    entries.push({ id: s.id, before: snap(s), after: null });
    ops.push({ op: "del", id: s.id });
  }
  shapes.clear();
  setSelected(null);
  sendOps(ops);
  pushUndo(entries);
  dirty = true;
}

function setStatus(on) {
  document.getElementById("statusDot")?.classList.toggle("on", on);
  if (!on) document.getElementById("statusText").textContent = "reconnecting";
}
function setOnline(n) {
  document.getElementById("statusText").textContent = n > 1 ? `${n} devices` : "";
}

function toast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add("show");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => toastEl.classList.remove("show"), 2600);
}

// ============================== panel layout: drag, resize, handedness ==============================

function defaultLayout() {
  const W = window.innerWidth, H = window.innerHeight;
  const right = prefs.handed === "right";
  const barH = bottomBar.offsetHeight + 24;
  const dockH = dock.offsetHeight || 260;
  const spH = stylePanel.offsetHeight || 200;
  return {
    dock: {
      x: 0, y: H - dockH - barH - 12,
      edge: right ? "right" : "left", orient: "v",
    },
    stylePanel: {
      x: 0, y: Math.max(12, H - dockH - barH - spH - 24),
      edge: right ? "right" : "left", orient: "v",
    },
  };
}

function setOrient(key, orient) {
  const el = key === "dock" ? dock : stylePanel;
  el.classList.toggle("horizontal", orient === "h");
  if (key === "stylePanel" && orient !== "h" && prefs.panels.stylePanel?.w) {
    stylePanel.style.width = prefs.panels.stylePanel.w + "px";
  }
}

function applyLayout() {
  const def = defaultLayout();
  for (const key of ["dock", "stylePanel"]) {
    const el = key === "dock" ? dock : stylePanel;
    const p = { ...def[key], ...(prefs.panels[key] || {}) };
    setOrient(key, p.orient || "v");
    const r = el.getBoundingClientRect();
    let x = p.x, y = p.y;
    if (p.edge === "left") x = 12;
    else if (p.edge === "right") x = window.innerWidth - r.width - 12;
    else if (p.edge === "bottom") y = window.innerHeight - r.height - 12;
    el.style.left = x + "px";
    el.style.top = y + "px";
  }
  clampPanels();
}

// snap a just-dragged panel to a nearby edge and re-orient it
const SNAP = 56;
function snapAfterDrag(key, el) {
  const W = window.innerWidth, H = window.innerHeight;
  let r = el.getBoundingClientRect();
  const dLeft = r.left, dRight = W - r.right, dBottom = H - r.bottom;
  const m = Math.min(dLeft, dRight, dBottom);
  let edge = null;
  if (m < SNAP) edge = m === dBottom ? "bottom" : m === dLeft ? "left" : "right";

  const orient = edge === "bottom" ? "h" : edge ? "v" : (prefs.panels[key]?.orient || "v");
  setOrient(key, orient);
  r = el.getBoundingClientRect(); // size may have changed with orientation

  let x = r.left, y = r.top;
  if (edge === "left") x = 12;
  else if (edge === "right") x = W - r.width - 12;
  else if (edge === "bottom") y = H - r.height - 12;
  x = Math.min(Math.max(0, x), Math.max(0, W - r.width));
  y = Math.min(Math.max(0, y), Math.max(0, H - r.height));
  el.style.left = x + "px";
  el.style.top = y + "px";

  prefs.panels[key] = { ...(prefs.panels[key] || {}), x, y, edge, orient };
  savePrefs();
}

function clampPanels() {
  for (const el of [dock, stylePanel]) {
    const r = el.getBoundingClientRect();
    const x = Math.min(Math.max(0, r.left), Math.max(0, window.innerWidth - r.width));
    const y = Math.min(Math.max(0, r.top), Math.max(0, window.innerHeight - r.height));
    el.style.left = x + "px";
    el.style.top = y + "px";
  }
}

// dragging via grips
for (const grip of document.querySelectorAll(".grip")) {
  const key = grip.dataset.drag;
  const el = key === "dock" ? dock : stylePanel;
  grip.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    try { grip.setPointerCapture(e.pointerId); } catch {}
    const r = el.getBoundingClientRect();
    const off = { x: e.clientX - r.left, y: e.clientY - r.top };
    const move = (ev) => {
      el.style.left = ev.clientX - off.x + "px";
      el.style.top = ev.clientY - off.y + "px";
    };
    const up = () => {
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("pointerup", up);
      snapAfterDrag(key, el);
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", up);
  });
}

// style panel resize (corner handle)
const resizeHandle = document.getElementById("resizeHandle");
resizeHandle.addEventListener("pointerdown", (e) => {
  e.preventDefault();
  e.stopPropagation();
  try { resizeHandle.setPointerCapture(e.pointerId); } catch {}
  const startW = stylePanel.getBoundingClientRect().width;
  const startX = e.clientX;
  const move = (ev) => {
    const w = Math.min(336, Math.max(56, startW + (ev.clientX - startX)));
    stylePanel.style.width = w + "px";
  };
  const up = () => {
    resizeHandle.removeEventListener("pointermove", move);
    resizeHandle.removeEventListener("pointerup", up);
    const rr = stylePanel.getBoundingClientRect();
    prefs.panels.stylePanel = { ...(prefs.panels.stylePanel || {}), w: rr.width };
    savePrefs();
    applyLayout(); // keeps a snapped panel flush to its edge after resizing
  };
  resizeHandle.addEventListener("pointermove", move);
  resizeHandle.addEventListener("pointerup", up);
});

function toggleHanded() {
  prefs.handed = prefs.handed === "right" ? "left" : "right";
  // mirror custom positions and snapped edges across the vertical axis
  for (const key of ["dock", "stylePanel"]) {
    if (prefs.panels[key]) {
      const el = key === "dock" ? dock : stylePanel;
      const r = el.getBoundingClientRect();
      prefs.panels[key].x = window.innerWidth - r.left - r.width;
      if (prefs.panels[key].edge === "left") prefs.panels[key].edge = "right";
      else if (prefs.panels[key].edge === "right") prefs.panels[key].edge = "left";
    }
  }
  savePrefs();
  applyLayout();
  toast(prefs.handed === "right" ? "Right-handed layout" : "Left-handed layout");
}

// ============================== modal (confirm/prompt — window.confirm is
// silently suppressed in iOS home-screen apps) ==============================

const modalOverlay = document.getElementById("modalOverlay");
const modalTitle = document.getElementById("modalTitle");
const modalInput = document.getElementById("modalInput");
const modalOk = document.getElementById("modalOk");
const modalCancel = document.getElementById("modalCancel");
const modalAlt = document.getElementById("modalAlt");
const modalColor = document.getElementById("modalColor");

// resolves: string/true = OK, {alt:true} = alt (destructive) button, null = cancel
function showModal({ title, input = false, value = "", color = null, okLabel = "OK", altLabel = null }) {
  return new Promise((resolve) => {
    finalizeGesture(); // a dialog interrupts any in-flight ink cleanly
    modalTitle.textContent = title;
    modalInput.style.display = input ? "block" : "none";
    modalInput.value = value;
    modalColor.style.display = color ? "block" : "none";
    if (color) modalColor.value = /^#[0-9a-fA-F]{6}$/.test(color) ? color : "#1a6ee0";
    modalOk.textContent = okLabel;
    modalAlt.style.display = altLabel ? "block" : "none";
    if (altLabel) modalAlt.textContent = altLabel;
    modalOverlay.classList.add("open");
    if (input) setTimeout(() => modalInput.focus(), 60);
    const done = (result) => {
      modalOverlay.classList.remove("open");
      modalOk.onclick = modalCancel.onclick = modalOverlay.onclick = modalAlt.onclick = null;
      modalInput.onkeydown = null;
      resolve(result);
    };
    modalOk.onclick = () =>
      done(color ? modalColor.value : input ? modalInput.value.trim() || null : true);
    modalCancel.onclick = () => done(null);
    modalAlt.onclick = () => done({ alt: true });
    modalOverlay.onclick = (e) => {
      if (e.target === modalOverlay) done(null);
    };
    modalInput.onkeydown = (e) => {
      e.stopPropagation();
      if (e.key === "Enter") modalOk.click();
      if (e.key === "Escape") done(null);
    };
  });
}

// Feedback ticks. iOS exposes no vibration API; the switch-toggle haptic
// loophole (iOS 17.4) is patched on modern versions, so we fire it
// synchronously as a best effort AND play a very quiet audible tick so
// detents are perceivable either way.
const hapticSwitch = document.getElementById("hapticSwitch");
let audioCtx = null;

function audioTick(strong) {
  try {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === "suspended") audioCtx.resume();
    const t = audioCtx.currentTime;
    const osc = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    osc.frequency.value = strong ? 950 : 1500;
    g.gain.setValueAtTime(strong ? 0.1 : 0.045, t);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.03);
    osc.connect(g);
    g.connect(audioCtx.destination);
    osc.start(t);
    osc.stop(t + 0.035);
  } catch {}
}

function haptic(n = 1) {
  try { hapticSwitch.click(); } catch {} // synchronous: only chance of a real buzz
  audioTick(n > 1);
  if (n > 1) {
    setTimeout(() => {
      try { hapticSwitch.click(); } catch {}
      audioTick(true);
    }, 70);
  }
}

// ============================== board tree: projects & boards ==============================

const boardTree = document.getElementById("boardTree");
const treeBody = document.getElementById("treeBody");
const treeTitle = document.getElementById("treeTitle");
const treeToggle = document.getElementById("treeToggle");

const goTo = (conv, board) => {
  location.hash = `${conv}/${board}`; // hashchange reloads into the new room
};

async function api(pathname, body) {
  const res = await fetch(pathname, {
    method: body ? "POST" : "GET",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`${pathname} -> ${res.status}`);
  return res.json();
}

let registryCache = { conversations: [] };
prefs.treeClosed = prefs.treeClosed || {};

function applyTreeCollapsed() {
  boardTree.classList.toggle("collapsed", prefs.treeOpen === false);
}
treeToggle.addEventListener("click", () => {
  prefs.treeOpen = prefs.treeOpen === false ? true : false;
  savePrefs();
  applyTreeCollapsed();
});

async function loadTree() {
  try {
    registryCache = await api("/api/registry");
  } catch {
    return;
  }
  treeBody.innerHTML = "";
  let title = "Slate";

  for (const conv of registryCache.conversations) {
    const closed = !!prefs.treeClosed[conv.id];
    const row = document.createElement("div");
    row.className = "projRow" + (closed ? " closed" : "");
    row.dataset.conv = conv.id;
    const chev = document.createElement("span");
    chev.className = "projChev";
    chev.textContent = "\u25BC";
    const name = document.createElement("span");
    name.className = "projName";
    name.textContent = conv.name;
    const add = document.createElement("button");
    add.className = "projAdd";
    add.textContent = "+";
    add.title = "New board in " + conv.name;
    add.addEventListener("click", async (e) => {
      e.stopPropagation();
      const n = await showModal({ title: `New board in ${conv.name}`, input: true, okLabel: "Create" });
      if (!n) return;
      const b = await api("/api/boards", { conversation: conv.id, name: n });
      goTo(conv.id, b.id);
    });
    row.append(chev, name, add);

    // tap toggles collapse; long-press manages the project
    let projTimer = null;
    let projHeld = false;
    row.addEventListener("pointerdown", () => {
      projHeld = false;
      projTimer = setTimeout(async () => {
        projHeld = true;
        const res = await showModal({
          title: `Project \u201C${conv.name}\u201D`,
          input: true,
          value: conv.name,
          okLabel: "Rename",
          altLabel: "Delete",
        });
        if (res && res.alt) {
          const sure = await showModal({
            title: `Delete \u201C${conv.name}\u201D and ALL ${conv.boards.length} of its boards?`,
            okLabel: "Delete project",
          });
          if (!sure) return;
          await fetch(`/api/conversation/${conv.id}`, { method: "DELETE" });
          if (conv.id === ROOM.conv) goTo("sketchpad", "main");
          else loadTree();
        } else if (typeof res === "string" && res !== conv.name) {
          await api("/api/conversations", { id: conv.id, name: res });
          loadTree();
        }
      }, 550);
    });
    const projCancel = () => clearTimeout(projTimer);
    row.addEventListener("pointerup", projCancel);
    row.addEventListener("pointerleave", projCancel);
    row.addEventListener("pointercancel", projCancel);
    row.addEventListener("contextmenu", (e) => e.preventDefault());
    row.addEventListener("click", () => {
      if (projHeld) return;
      prefs.treeClosed[conv.id] = !prefs.treeClosed[conv.id];
      savePrefs();
      loadTree();
    });
    treeBody.appendChild(row);

    if (!closed) {
      for (const b of conv.boards) {
        const item = document.createElement("div");
        item.className = "boardRow" + (conv.id === ROOM.conv && b.id === ROOM.board ? " active" : "");
        item.textContent = b.name;
        if (conv.id === ROOM.conv && b.id === ROOM.board) title = `${conv.name} / ${b.name}`;

        // tap = switch; hold = manage; hold + drag = move to another project
        wireBoardRow(item, conv, b);
        treeBody.appendChild(item);
      }
    } else if (conv.id === ROOM.conv) {
      const b = conv.boards.find((x) => x.id === ROOM.board);
      if (b) title = `${conv.name} / ${b.name}`;
    }
  }

  const newProj = document.createElement("button");
  newProj.id = "newProjBtn";
  // (created in loadTree below)
  newProj.textContent = "+ New project";
  newProj.addEventListener("click", async () => {
    const n = await showModal({ title: "New project name", input: true, okLabel: "Create" });
    if (!n) return;
    const c = await api("/api/conversations", { name: n });
    goTo(c.id, "main");
  });
  treeBody.appendChild(newProj);

  treeTitle.textContent = title;
}
const dragGhost = document.getElementById("dragGhost");

function wireBoardRow(item, conv, b) {
  let pressTimer = null;
  let armed = false;
  let dragging = false;
  let suppressClick = false;

  item.addEventListener("pointerdown", (e) => {
    armed = false;
    dragging = false;
    suppressClick = false;
    const startX = e.clientX, startY = e.clientY;
    try { item.setPointerCapture(e.pointerId); } catch {}
    pressTimer = setTimeout(() => {
      armed = true;
      haptic(1);
      item.classList.add("armed");
    }, 500);

    const move = (ev) => {
      const dist = Math.hypot(ev.clientX - startX, ev.clientY - startY);
      if (!armed) {
        if (dist > 12) clearTimeout(pressTimer); // scrolling, not holding
        return;
      }
      if (!dragging && dist > 8) {
        dragging = true;
        dragGhost.textContent = b.name;
        dragGhost.style.display = "block";
      }
      if (dragging) {
        dragGhost.style.left = ev.clientX + 14 + "px";
        dragGhost.style.top = ev.clientY - 16 + "px";
        document.querySelectorAll(".projRow").forEach((r) => {
          const rr2 = r.getBoundingClientRect();
          const hit = ev.clientY >= rr2.top && ev.clientY <= rr2.bottom && r.dataset.conv !== conv.id;
          r.classList.toggle("dropTarget", hit);
        });
      }
    };

    const up = async (ev) => {
      clearTimeout(pressTimer);
      item.removeEventListener("pointermove", move);
      item.removeEventListener("pointerup", up);
      item.removeEventListener("pointercancel", up);
      item.classList.remove("armed");
      dragGhost.style.display = "none";
      const target = document.querySelector(".projRow.dropTarget");
      document.querySelectorAll(".projRow").forEach((r) => r.classList.remove("dropTarget"));

      if (dragging) {
        suppressClick = true;
        if (target) {
          const toConv = target.dataset.conv;
          haptic(2);
          const moved = await api("/api/boards/move", { conversation: conv.id, board: b.id, to: toConv });
          if (conv.id === ROOM.conv && b.id === ROOM.board) goTo(moved.conversation, moved.id);
          else loadTree();
        }
      } else if (armed) {
        suppressClick = true;
        const res = await showModal({
          title: `Board \u201C${b.name}\u201D`,
          input: true,
          value: b.name,
          okLabel: "Rename",
          altLabel: "Delete",
        });
        if (res && res.alt) {
          const sure = await showModal({
            title: `Delete \u201C${b.name}\u201D and everything on it?`,
            okLabel: "Delete board",
          });
          if (!sure) return;
          await fetch(`/api/board/${conv.id}/${b.id}`, { method: "DELETE" });
          if (conv.id === ROOM.conv && b.id === ROOM.board) goTo(conv.id, "main");
          else loadTree();
        } else if (typeof res === "string" && res !== b.name) {
          await api("/api/boards", { conversation: conv.id, id: b.id, name: res });
          loadTree();
        }
      }
    };

    item.addEventListener("pointermove", move);
    item.addEventListener("pointerup", up);
    item.addEventListener("pointercancel", up);
  });

  item.addEventListener("click", () => {
    if (!suppressClick && !(conv.id === ROOM.conv && b.id === ROOM.board)) goTo(conv.id, b.id);
  });
  item.addEventListener("contextmenu", (e) => e.preventDefault());
}

applyTreeCollapsed();
loadTree();

// page pinch-zoom must never happen — the canvas has its own zoom
document.addEventListener(
  "touchmove",
  (e) => {
    if (e.touches.length > 1) e.preventDefault();
  },
  { passive: false }
);

// ============================== keyboard ==============================

window.addEventListener("keydown", (e) => {
  if (editorContext) return;
  const mod = e.metaKey || e.ctrlKey;
  if (mod && e.key.toLowerCase() === "z") {
    e.preventDefault();
    e.shiftKey ? redo() : undo();
  } else if (!mod && (e.key === "Delete" || e.key === "Backspace")) {
    deleteSelection();
  } else if (mod && e.key.toLowerCase() === "d") {
    e.preventDefault();
    duplicateSelection();
  } else if (!mod) {
    const map = { v: "select", p: "pan", d: "draw", r: "shape", e: "erase", t: "text" };
    if (map[e.key.toLowerCase()]) setTool(map[e.key.toLowerCase()]);
  }
});

// ============================== boot ==============================

setTool("draw");
theme = prefs.theme || "light";
applyTheme();
applyLayout();
connect();

// agent access: window.sk exposes the store and camera
window.sk = {
  shapes, camera, zoomToFit,
  setTool, putShape, delShape,
  room: ROOM,
  diag: () => DIAG.slice(),
  get tool() { return tool; },
};
