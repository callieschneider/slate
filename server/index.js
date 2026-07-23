/**
 * Sketchpad v3 — our own live shared whiteboard. No frameworks, no licenses.
 *
 * - Serves the client from public/
 * - /ws websocket: op-based sync of a single shared shape store
 * - /uploads/:id PUT/GET: images and files on disk
 * - Persists to data/canvas.json (debounced + interval + on shutdown)
 *
 * Run: npm start   (port 4747; only dependency is `ws`)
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
const CANVAS_FILE = path.join(DATA_DIR, "canvas.json");
const PORT = 4747;
const MAX_UPLOAD = 60 * 1024 * 1024; // 60 MB

fs.mkdirSync(UPLOADS_DIR, { recursive: true });

// ---------- shared canvas state ----------

/** @type {Map<string, object>} shape id -> shape */
const shapes = new Map();

try {
  const saved = JSON.parse(fs.readFileSync(CANVAS_FILE, "utf8"));
  if (saved.v === 3 && Array.isArray(saved.shapes)) {
    for (const s of saved.shapes) shapes.set(s.id, s);
    console.log(`[canvas] loaded ${shapes.size} shapes`);
  } else {
    console.log("[canvas] old-format canvas file ignored, starting fresh");
  }
} catch {
  console.log("[canvas] starting with a fresh canvas");
}

let saveTimer = null;
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    persist();
  }, 1000);
}
function persist() {
  try {
    fs.writeFileSync(
      CANVAS_FILE,
      JSON.stringify({ v: 3, shapes: [...shapes.values()] })
    );
  } catch (e) {
    console.error("[persist] failed:", e.message);
  }
}
setInterval(persist, 30_000).unref();
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    persist();
    process.exit(0);
  });
}

function applyOps(ops) {
  for (const op of ops) {
    if (op.op === "put" && op.shape && op.shape.id) {
      shapes.set(op.shape.id, op.shape);
    } else if (op.op === "del" && op.id) {
      shapes.delete(op.id);
    }
  }
  scheduleSave();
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

function safeJoin(base, urlPath) {
  const p = path.normalize(path.join(base, urlPath));
  return p.startsWith(base) ? p : null;
}

const server = http.createServer((req, res) => {
  const url = decodeURIComponent(req.url.split("?")[0]);
  if (!url.startsWith("/uploads/") || req.method !== "GET") {
    console.log(`[req] ${req.method} ${url} from ${req.socket.remoteAddress}`);
  }

  if (url.startsWith("/uploads/")) {
    const file = safeJoin(UPLOADS_DIR, url.slice("/uploads/".length));
    if (!file) {
      res.writeHead(400);
      return res.end();
    }
    if (req.method === "PUT" || req.method === "POST") {
      let size = 0;
      const chunks = [];
      req.on("data", (c) => {
        size += c.length;
        if (size > MAX_UPLOAD) {
          res.writeHead(413);
          res.end();
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on("end", () => {
        fs.writeFileSync(file, Buffer.concat(chunks));
        console.log(`[upload] ${path.basename(file)} (${(size / 1024).toFixed(0)} KB)`);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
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
          "Content-Type":
            MIME[path.extname(file).toLowerCase()] || "application/octet-stream",
          "Cache-Control": "public, max-age=31536000, immutable",
        });
        res.end(data);
      });
      return;
    }
  }

  if (req.method === "GET" && url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify({ ok: true, shapes: shapes.size, sessions: wss.clients.size })
    );
  }

  if (req.method === "GET") {
    const file = safeJoin(PUBLIC, url === "/" ? "index.html" : url);
    fs.readFile(file || "", (err, data) => {
      if (err) {
        res.writeHead(404);
        return res.end("not found");
      }
      res.writeHead(200, {
        "Content-Type":
          MIME[path.extname(file).toLowerCase()] || "application/octet-stream",
      });
      res.end(data);
    });
    return;
  }

  res.writeHead(404);
  res.end();
});

// ---------- websocket sync ----------

const wss = new WebSocketServer({ server, path: "/ws" });

wss.on("connection", (ws, req) => {
  console.log(`[ws] connect from ${req.socket.remoteAddress} (${wss.clients.size} online)`);
  ws.send(JSON.stringify({ t: "init", shapes: [...shapes.values()] }));
  broadcastPresence();

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg.t === "ops" && Array.isArray(msg.ops)) {
      applyOps(msg.ops);
      const out = JSON.stringify({ t: "ops", ops: msg.ops });
      for (const client of wss.clients) {
        if (client !== ws && client.readyState === 1) client.send(out);
      }
    }
  });

  ws.on("close", () => {
    console.log(`[ws] disconnect (${wss.clients.size} online)`);
    broadcastPresence();
  });
});

function broadcastPresence() {
  const out = JSON.stringify({ t: "presence", online: wss.clients.size });
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(out);
  }
}

function lanAddresses() {
  const out = [];
  for (const ifaces of Object.values(os.networkInterfaces())) {
    for (const i of ifaces || []) {
      if (i.family === "IPv4" && !i.internal) out.push(i.address);
    }
  }
  return out;
}

server.listen(PORT, "0.0.0.0", () => {
  console.log("Sketchpad v3 (our own live canvas) running:");
  console.log(`  Mac:     http://localhost:${PORT}`);
  for (const a of lanAddresses()) console.log(`  Device:  http://${a}:${PORT}`);
  console.log(`Canvas data -> ${CANVAS_FILE}`);
});
