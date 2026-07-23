/**
 * Sketchpad v2 — one shared live tldraw canvas for all devices.
 *
 * - Serves the built client (dist/)
 * - /connect websocket -> tldraw sync room (single room, authoritative state)
 * - /uploads/:id PUT/GET -> pasted/dropped images and files on disk
 * - Canvas persists to data/canvas.json (survives restarts)
 *
 * Run: npm start   (port 4747)
 */
import http from "http";
import fs from "fs";
import path from "path";
import os from "os";
import crypto from "crypto";
import { fileURLToPath } from "url";
import { WebSocketServer } from "ws";
import { TLSocketRoom } from "@tldraw/sync-core";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const DIST = path.join(ROOT, "dist");
const DATA_DIR = path.join(ROOT, "data");
const UPLOADS_DIR = path.join(DATA_DIR, "uploads");
const SNAPSHOT_FILE = path.join(DATA_DIR, "canvas.json");
const PORT = 4747;
const MAX_UPLOAD = 60 * 1024 * 1024; // 60 MB

fs.mkdirSync(UPLOADS_DIR, { recursive: true });

// ---------- room + persistence ----------

let initialSnapshot;
try {
  initialSnapshot = JSON.parse(fs.readFileSync(SNAPSHOT_FILE, "utf8"));
  console.log("[room] loaded existing canvas from data/canvas.json");
} catch {
  console.log("[room] starting with a fresh canvas");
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
    const snapshot = room.getCurrentSnapshot();
    fs.writeFileSync(SNAPSHOT_FILE, JSON.stringify(snapshot));
  } catch (e) {
    console.error("[persist] failed:", e.message);
  }
}

const room = new TLSocketRoom({
  initialSnapshot,
  onDataChange: scheduleSave,
});

setInterval(persist, 30_000).unref();
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    persist();
    process.exit(0);
  });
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
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".map": "application/json",
};

function safeJoin(base, urlPath) {
  const p = path.normalize(path.join(base, urlPath));
  return p.startsWith(base) ? p : null;
}

const server = http.createServer((req, res) => {
  const url = decodeURIComponent(req.url.split("?")[0]);
  console.log(`[req] ${req.method} ${url} from ${req.socket.remoteAddress}`);

  // uploads (pasted images / files)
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
          "Content-Type": MIME[path.extname(file).toLowerCase()] || "application/octet-stream",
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
      JSON.stringify({ ok: true, sessions: room.getSessions().length })
    );
  }

  // static client
  if (req.method === "GET") {
    let file = safeJoin(DIST, url === "/" ? "index.html" : url);
    if (file && !fs.existsSync(file)) file = path.join(DIST, "index.html"); // SPA fallback
    fs.readFile(file, (err, data) => {
      if (err) {
        res.writeHead(500);
        return res.end("client not built — run: npm run build");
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

// ---------- websocket sync ----------

const wss = new WebSocketServer({ noServer: true });

server.on("upgrade", (req, socket, head) => {
  if (!req.url.startsWith("/connect")) {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    const sessionId =
      new URL(req.url, "http://x").searchParams.get("sessionId") ||
      crypto.randomUUID();
    console.log(`[ws] connect ${sessionId} from ${socket.remoteAddress}`);
    room.handleSocketConnect({ sessionId, socket: ws });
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

server.listen(PORT, "0.0.0.0", () => {
  console.log("Sketchpad (live canvas) running:");
  console.log(`  Mac:     http://localhost:${PORT}`);
  for (const a of lanAddresses()) console.log(`  Device:  http://${a}:${PORT}`);
  console.log(`Canvas data -> ${SNAPSHOT_FILE}`);
});
