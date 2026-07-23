#!/usr/bin/env node
/**
 * Sketchpad server — serves the iPad drawing page and saves snapshots
 * as timestamped PNGs into ./snapshots/.
 *
 * Zero dependencies. Run: node server.js   (port 4747)
 */
const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");

const PORT = 4747;
const ROOT = __dirname;
const SNAP_DIR = path.join(ROOT, "snapshots");
const MAX_BODY = 30 * 1024 * 1024; // 30 MB

fs.mkdirSync(SNAP_DIR, { recursive: true });

function timestampName() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return (
    `sketch-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}` +
    `-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}` +
    `-${p(d.getMilliseconds(), 3)}.png`
  );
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

const server = http.createServer((req, res) => {
  console.log(`[req] ${req.method} ${req.url} from ${req.socket.remoteAddress}`);
  if (req.method === "GET" && (req.url === "/" || req.url === "/index.html")) {
    fs.readFile(path.join(ROOT, "index.html"), (err, data) => {
      if (err) {
        res.writeHead(500);
        return res.end("index.html missing");
      }
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(data);
    });
    return;
  }

  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ ok: true, snapshots: SNAP_DIR }));
  }

  if (req.method === "POST" && req.url === "/snapshot") {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        res.writeHead(413);
        res.end("too large");
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const m = /^data:image\/png;base64,(.+)$/.exec(body.dataUrl || "");
        if (!m) {
          res.writeHead(400, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: "expected PNG data URL" }));
        }
        const file = timestampName();
        fs.writeFileSync(path.join(SNAP_DIR, file), Buffer.from(m[1], "base64"));
        console.log(`[snapshot] ${file}`);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, file }));
      } catch (e) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: String(e.message || e) }));
      }
    });
    return;
  }

  res.writeHead(404);
  res.end("not found");
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Sketchpad running:`);
  console.log(`  Mac:   http://localhost:${PORT}`);
  for (const a of lanAddresses()) console.log(`  iPad:  http://${a}:${PORT}`);
  console.log(`Snapshots -> ${SNAP_DIR}`);
});
