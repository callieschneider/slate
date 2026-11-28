/**
 * Sketchpad — live shared canvas platform for Callie + agents.
 *
 * Structure: conversations (one per project, typically) contain boards.
 * Every board is a live-synced room. Agents read/write boards over HTTP
 * while humans draw over websocket — everyone sees everything live.
 *
 * HTTP API (for agents):
 *   GET  /api/registry                          conversations + boards
 *   POST /api/conversations {id?, name}         create conversation
 *   POST /api/boards {conversation, id?, name}  create board
 *   GET  /api/board/:conv/:board                {shapes: [...]}
 *   POST /api/board/:conv/:board/ops {ops}      apply ops, live-broadcast
 *   GET  /api/events?since=<ms>                 user interaction events
 *   PUT  /uploads/:id  /  GET /uploads/:id      binary files (images)
 *
 * Websocket: /ws?room=<conv>/<board>
 *   server -> {t:'init', shapes} {t:'ops', ops} {t:'presence', online} {t:'event', ...}
 *   client -> {t:'ops', ops} {t:'event', kind, ...}
 *
 * Run: npm start  (port 4747; only dependency is `ws`)
 */
import http from "http";
import fs from "fs";
import path from "path";
import os from "os";
import { fileURLToPath } from "url";
import { WebSocketServer } from "ws";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const PUBLIC = path.join(ROOT, "public");
const DATA_DIR = path.join(ROOT, "data");
const UPLOADS_DIR = path.join(DATA_DIR, "uploads");
const BOARDS_DIR = path.join(DATA_DIR, "boards");
const REGISTRY_FILE = path.join(DATA_DIR, "registry.json");
const EVENTS_FILE = path.join(DATA_DIR, "events.jsonl");
const PORT = 4747;
const MAX_UPLOAD = 60 * 1024 * 1024;
const MAX_JSON = 20 * 1024 * 1024;

fs.mkdirSync(UPLOADS_DIR, { recursive: true });
fs.mkdirSync(BOARDS_DIR, { recursive: true });

// ---------- registry ----------

const slug = (s) =>
  String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "x";

let registry = { conversations: [] };
try {
  registry = JSON.parse(fs.readFileSync(REGISTRY_FILE, "utf8"));
} catch {}

function saveRegistry() {
  fs.writeFileSync(REGISTRY_FILE, JSON.stringify(registry, null, 2));
}

function findConv(id) {
  return registry.conversations.find((c) => c.id === id);
}

function ensureConversation(id, name) {
  let c = findConv(id);
  if (!c) {
    c = { id, name: name || id, created: Date.now(), boards: [] };
    registry.conversations.push(c);
    saveRegistry();
  } else if (name && name !== c.name) {
    c.name = name; // rename
    saveRegistry();
  }
  return c;
}

function ensureBoard(convId, boardId, name) {
  const c = ensureConversation(convId, convId);
  let b = c.boards.find((x) => x.id === boardId);
  if (!b) {
    b = { id: boardId, name: name || boardId, created: Date.now() };
    c.boards.push(b);
    saveRegistry();
  } else if (name && name !== b.name) {
    b.name = name; // rename
    saveRegistry();
  }
  return b;
}

// ---------- rooms ----------

const rooms = new Map(); // "conv/board" -> {shapes: Map, clients: Set, saveTimer}

const boardFile = (key) => path.join(BOARDS_DIR, key.replace("/", "__") + ".json");

function getRoom(key) {
  let room = rooms.get(key);
  if (room) return room;
  room = { key, shapes: new Map(), clients: new Set(), saveTimer: null };
  try {
    const saved = JSON.parse(fs.readFileSync(boardFile(key), "utf8"));
    for (const s of saved.shapes || []) room.shapes.set(s.id, s);
  } catch {}
  rooms.set(key, room);
  return room;
}

function scheduleSave(room) {
  if (room.saveTimer) return;
  room.saveTimer = setTimeout(() => {
    room.saveTimer = null;
    persistRoom(room);
  }, 1000);
}

function persistRoom(room) {
  try {
    fs.writeFileSync(boardFile(room.key), JSON.stringify({ v: 3, shapes: [...room.shapes.values()] }));
  } catch (e) {
    console.error(`[persist] ${room.key} failed:`, e.message);
  }
}

function persistAll() {
  for (const room of rooms.values()) persistRoom(room);
}
setInterval(persistAll, 30_000).unref();
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    persistAll();
    process.exit(0);
  });
}

function applyOps(room, ops) {
  for (const op of ops) {
    if (op.op === "put" && op.shape && op.shape.id) room.shapes.set(op.shape.id, op.shape);
    else if (op.op === "del" && op.id) room.shapes.delete(op.id);
  }
  scheduleSave(room);
}

function broadcast(room, data, except) {
  const out = typeof data === "string" ? data : JSON.stringify(data);
  for (const client of room.clients) {
    if (client !== except && client.readyState === 1) client.send(out);
  }
}

// ---------- one-time migration from single-canvas v3 ----------

const legacyFile = path.join(DATA_DIR, "canvas.json");
if (fs.existsSync(legacyFile) && !fs.existsSync(boardFile("sketchpad/main"))) {
  try {
    const old = JSON.parse(fs.readFileSync(legacyFile, "utf8"));
    if (old.v === 3 && Array.isArray(old.shapes)) {
      fs.writeFileSync(boardFile("sketchpad/main"), JSON.stringify(old));
      ensureConversation("sketchpad", "Sketchpad");
      ensureBoard("sketchpad", "main", "Main");
      fs.renameSync(legacyFile, path.join(DATA_DIR, "canvas-v3-migrated.json"));
      console.log(`[migrate] canvas.json -> boards/sketchpad__main.json (${old.shapes.length} shapes)`);
    }
  } catch (e) {
    console.error("[migrate] failed:", e.message);
  }
}
ensureBoard("sketchpad", "main", "Main");

// ---------- events ----------

function logEvent(evt) {
  fs.appendFileSync(EVENTS_FILE, JSON.stringify(evt) + "\n");
}

function readEvents(sinceMs) {
  try {
    return fs
      .readFileSync(EVENTS_FILE, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((e) => e.ts > sinceMs);
  } catch {
    return [];
  }
}

// ---------- http ----------

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".heic": "image/heic",
  ".ico": "image/x-icon",
};

const json = (res, code, obj) => {
  res.writeHead(code, { "Content-Type": "application/json" });
  res.end(JSON.stringify(obj));
};

function safeJoin(base, urlPath) {
  const p = path.normalize(path.join(base, urlPath));
  return p.startsWith(base) ? p : null;
}

function readBody(req, res, limit, cb) {
  let size = 0;
  const chunks = [];
  req.on("data", (c) => {
    size += c.length;
    if (size > limit) {
      res.writeHead(413);
      res.end();
      req.destroy();
      return;
    }
    chunks.push(c);
  });
  req.on("end", () => cb(Buffer.concat(chunks)));
}

const server = http.createServer((req, res) => {
  const url = decodeURIComponent(req.url.split("?")[0]);
  const query = new URL(req.url, "http://x").searchParams;
  if (!url.startsWith("/uploads/") || req.method !== "GET") {
    console.log(`[req] ${req.method} ${url} from ${req.socket.remoteAddress}`);
  }

  // ----- uploads -----
  if (url.startsWith("/uploads/")) {
    const file = safeJoin(UPLOADS_DIR, url.slice("/uploads/".length));
    if (!file) return json(res, 400, { error: "bad path" });
    if (req.method === "PUT" || req.method === "POST") {
      readBody(req, res, MAX_UPLOAD, (buf) => {
        fs.writeFileSync(file, buf);
        console.log(`[upload] ${path.basename(file)} (${(buf.length / 1024).toFixed(0)} KB)`);
        json(res, 200, { ok: true, src: url });
      });
      return;
    }
    if (req.method === "GET") {
      fs.readFile(file, (err, data) => {
        if (err) {
          res.writeHead(404);
          return res.end();
        }
        res.writeHead(200, {
          "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream",
          "Cache-Control": "public, max-age=31536000, immutable",
        });
        res.end(data);
      });
      return;
    }
  }

  // ----- agent API -----
  if (url === "/api/registry" && req.method === "GET") {
    return json(res, 200, registry);
  }

  if (url === "/api/conversations" && req.method === "POST") {
    readBody(req, res, MAX_JSON, (buf) => {
      try {
        const body = JSON.parse(buf.toString("utf8") || "{}");
        const id = body.id ? slug(body.id) : slug(body.name);
        const c = ensureConversation(id, body.name || id);
        ensureBoard(id, "main", "Main");
        json(res, 200, c);
      } catch (e) {
        json(res, 400, { error: String(e.message) });
      }
    });
    return;
  }

  // move a board to another conversation
  if (url === "/api/boards/move" && req.method === "POST") {
    readBody(req, res, MAX_JSON, (buf) => {
      try {
        const body = JSON.parse(buf.toString("utf8"));
        const fromConv = slug(body.conversation);
        const boardId = slug(body.board);
        const toConv = slug(body.to);
        const src = findConv(fromConv);
        const b = src?.boards.find((x) => x.id === boardId);
        if (!b) return json(res, 404, { error: "board not found" });
        const dest = ensureConversation(toConv, body.toName || toConv);
        let newId = boardId;
        let n = 2;
        while (dest.boards.some((x) => x.id === newId)) newId = `${boardId}-${n++}`;

        const fromKey = `${fromConv}/${boardId}`;
        const toKey = `${toConv}/${newId}`;
        const room = rooms.get(fromKey);
        if (room) {
          persistRoom(room);
          broadcast(room, { t: "boardMoved", conv: toConv, board: newId });
          for (const client of room.clients) client.close();
          rooms.delete(fromKey);
        }
        try {
          if (fs.existsSync(boardFile(fromKey))) fs.renameSync(boardFile(fromKey), boardFile(toKey));
        } catch {}
        src.boards = src.boards.filter((x) => x.id !== boardId);
        dest.boards.push({ ...b, id: newId });
        saveRegistry();
        console.log(`[board] moved ${fromKey} -> ${toKey}`);
        json(res, 200, { ok: true, conversation: toConv, id: newId });
      } catch (e) {
        json(res, 400, { error: String(e.message) });
      }
    });
    return;
  }

  // delete an entire conversation (and all of its boards)
  const convMatch = url.match(/^\/api\/conversation\/([^/]+)$/);
  if (convMatch && req.method === "DELETE") {
    const cid = slug(convMatch[1]);
    const c = findConv(cid);
    if (!c) return json(res, 404, { error: "not found" });
    for (const b of [...c.boards]) {
      const key = `${cid}/${b.id}`;
      const room = rooms.get(key);
      if (room) {
        broadcast(room, { t: "boardDeleted" });
        for (const client of room.clients) client.close();
        rooms.delete(key);
      }
      try { fs.rmSync(boardFile(key), { force: true }); } catch {}
    }
    registry.conversations = registry.conversations.filter((x) => x.id !== cid);
    saveRegistry();
    console.log(`[conv] deleted ${cid} (${c.boards.length} boards)`);
    return json(res, 200, { ok: true });
  }

  if (url === "/api/boards" && req.method === "POST") {
    readBody(req, res, MAX_JSON, (buf) => {
      try {
        const body = JSON.parse(buf.toString("utf8") || "{}");
        if (!body.conversation) return json(res, 400, { error: "conversation required" });
        const conv = slug(body.conversation);
        const id = body.id ? slug(body.id) : slug(body.name);
        const b = ensureBoard(conv, id, body.name || id);
        json(res, 200, { conversation: conv, ...b });
      } catch (e) {
        json(res, 400, { error: String(e.message) });
      }
    });
    return;
  }

  const boardMatch = url.match(/^\/api\/board\/([^/]+)\/([^/]+)(\/ops)?$/);
  if (boardMatch) {
    const key = `${boardMatch[1]}/${boardMatch[2]}`;
    const room = getRoom(key);
    if (!boardMatch[3] && req.method === "GET") {
      return json(res, 200, { key, shapes: [...room.shapes.values()] });
    }
    if (!boardMatch[3] && req.method === "DELETE") {
      broadcast(room, { t: "boardDeleted" });
      for (const client of room.clients) client.close();
      rooms.delete(key);
      try { fs.rmSync(boardFile(key), { force: true }); } catch {}
      const c = findConv(boardMatch[1]);
      if (c) {
        c.boards = c.boards.filter((b) => b.id !== boardMatch[2]);
        saveRegistry();
      }
      console.log(`[board] deleted ${key}`);
      return json(res, 200, { ok: true });
    }
    if (boardMatch[3] && req.method === "POST") {
      readBody(req, res, MAX_JSON, (buf) => {
        try {
          const body = JSON.parse(buf.toString("utf8"));
          if (!Array.isArray(body.ops)) return json(res, 400, { error: "ops array required" });
          ensureBoard(boardMatch[1], boardMatch[2]);
          applyOps(room, body.ops);
          broadcast(room, { t: "ops", ops: body.ops });
          json(res, 200, { ok: true, shapes: room.shapes.size });
        } catch (e) {
          json(res, 400, { error: String(e.message) });
        }
      });
      return;
    }
  }

  if (url === "/api/events" && req.method === "GET") {
    const since = Number(query.get("since") || 0);
    return json(res, 200, { now: Date.now(), events: readEvents(since) });
  }

  if (url === "/health" && req.method === "GET") {
    return json(res, 200, {
      ok: true,
      rooms: [...rooms.values()].map((r) => ({ key: r.key, shapes: r.shapes.size, online: r.clients.size })),
    });
  }

  // ----- static client -----
  if (req.method === "GET") {
    const file = safeJoin(PUBLIC, url === "/" ? "index.html" : url);
    fs.readFile(file || "", (err, data) => {
      if (err) {
        res.writeHead(404);
        return res.end("not found");
      }
      res.writeHead(200, {
        "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream",
      });
      res.end(data);
    });
    return;
  }

  res.writeHead(404);
  res.end();
});

// ---------- websocket ----------

const wss = new WebSocketServer({ server, path: "/ws" });

wss.on("connection", (ws, req) => {
  const query = new URL(req.url, "http://x").searchParams;
  const raw = query.get("room") || "sketchpad/main";
  const [conv, board] = raw.split("/");
  const key = `${slug(conv)}/${slug(board || "main")}`;
  // NOTE: joining does NOT register the board — otherwise stale clients
  // resurrect deleted boards on reconnect. Registration happens via the API
  // and the board bar only.
  const room = getRoom(key);
  room.clients.add(ws);
  console.log(`[ws] join ${key} from ${req.socket.remoteAddress} (${room.clients.size} online)`);

  ws.send(JSON.stringify({ t: "init", shapes: [...room.shapes.values()] }));
  broadcast(room, { t: "presence", online: room.clients.size });

  ws.on("message", (rawMsg) => {
    let msg;
    try {
      msg = JSON.parse(rawMsg);
    } catch {
      return;
    }
    if (msg.t === "ops" && Array.isArray(msg.ops)) {
      applyOps(room, msg.ops);
      broadcast(room, { t: "ops", ops: msg.ops }, ws);
    } else if (msg.t === "event") {
      const evt = { ...msg, t: undefined, board: key, ts: Date.now() };
      delete evt.t;
      logEvent(evt);
      broadcast(room, { t: "event", ...evt }, ws);
      console.log(`[event] ${key}: ${msg.kind} ${msg.label || msg.shapeId || ""}`);
    }
  });

  ws.on("close", () => {
    room.clients.delete(ws);
    broadcast(room, { t: "presence", online: room.clients.size });
  });
});

function lanAddresses() {
  const out = [];
  for (const ifaces of Object.values(os.networkInterfaces())) {
    for (const i of ifaces || []) {
      if (i.family === "IPv4" && !i.internal) out.push(i.address);
    }
  }
  return out;
}

const HOST = process.env.HOST || "127.0.0.1";
server.listen(PORT, HOST, () => {
  console.log("Slate running:");
  console.log(`  Mac:     http://localhost:${PORT}`);
  if (HOST === "0.0.0.0") {
    for (const a of lanAddresses()) console.log(`  Device:  http://${a}:${PORT}`);
  }
  console.log(`Boards -> ${BOARDS_DIR}`);
});
