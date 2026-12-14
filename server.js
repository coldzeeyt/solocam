// solocam: private phone camera -> watch page relay.
// The phone encodes video/audio with WebCodecs and sends chunks over a WebSocket.
// The server forwards them to every watch page. Nothing is stored.

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 8080;
const KEY = process.env.STREAM_KEY || "";
if (!KEY) console.warn("STREAM_KEY is not set: anyone could connect. Set it in Railway variables.");

const PUB = path.join(__dirname, "public");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".json": "application/json", ".png": "image/png" };

function keyOk(k) {
  if (!KEY) return true;
  const a = Buffer.from(String(k || ""));
  const b = Buffer.from(KEY);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  let p = url.pathname;
  if (p === "/health") { res.writeHead(200); return res.end("ok"); }
  if (p === "/" || p === "/go") p = "/go.html";
  else if (p === "/watch") p = "/watch.html";
  else if (p === "/status") p = "/status.html";
  const file = path.join(PUB, path.normalize(p).replace(/^(\.\.[/\\])+/, ""));
  if (!file.startsWith(PUB)) { res.writeHead(404); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end("not found"); }
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-cache" });
    res.end(data);
  });
});

// ---- relay ----
// Binary message layout (sender -> server -> viewers):
//   byte 0: type  1 = video config (JSON), 2 = video chunk, 3 = audio config (JSON), 4 = audio chunk
//   byte 1: flags bit0 = keyframe
//   bytes 2..9: timestamp (float64, microseconds)
//   rest: payload
const T_VCONF = 1, T_VCHUNK = 2, T_ACONF = 3, T_ACHUNK = 4;

let sender = null;
const viewers = new Set();   // watch pages (get video + audio + JSON)
const statusers = new Set(); // status pages (JSON only)
let lastVideoConfig = null;
let lastAudioConfig = null;
let lastTele = null;         // phone battery / network / bitrate
let lastScenes = null;       // Meld scene list, reported by a watch page running inside Meld
let lastViewerStats = null;  // fps the PC is actually getting
let endedOnPurpose = false;
let showStatus = false;
let steady = false;            // phone's "Steady" toggle: bigger smoothing buffer on the watch page       // phone's "PC status" toggle: show the status label on the watch page

function toAllJSON(obj, withViewers = true) {
  const s = JSON.stringify(obj);
  for (const c of statusers) if (c.readyState === 1) c.send(s);
  if (withViewers) for (const v of viewers) if (v.readyState === 1) v.send(s);
}

const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 4 * 1024 * 1024 });

server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname !== "/ws" || !keyOk(url.searchParams.get("key"))) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    return socket.destroy();
  }
  const r = url.searchParams.get("role");
  const role = r === "send" ? "send" : r === "status" ? "status" : "watch";
  wss.handleUpgrade(req, socket, head, (ws) => onConnect(ws, role));
});

function sendJSON(ws, obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function viewerCaps() {
  // Codecs every watcher can decode (intersection). null = no watchers yet.
  let caps = null;
  for (const v of viewers) {
    if (!v.caps) continue;
    caps = caps ? caps.filter((c) => v.caps.includes(c)) : v.caps.slice();
  }
  return caps;
}

function tellSender() {
  sendJSON(sender, { t: "viewers", n: viewers.size, caps: viewerCaps() });
}

function onConnect(ws, role) {
  ws.isAlive = true;
  ws.on("pong", () => (ws.isAlive = true));

  if (role === "status") {
    statusers.add(ws);
    sendJSON(ws, { t: "live", live: !!sender, reason: endedOnPurpose ? "ended" : "lost" });
    if (lastTele) sendJSON(ws, lastTele);
    if (lastViewerStats) sendJSON(ws, lastViewerStats);
    if (lastScenes) sendJSON(ws, lastScenes);
    ws.on("close", () => statusers.delete(ws));
    return;
  }

  if (role === "send") {
    if (sender) { sendJSON(sender, { t: "replaced" }); sender.close(); }
    sender = ws;
    endedOnPurpose = false;
    lastVideoConfig = lastAudioConfig = null;
    for (const v of viewers) v.needKey = true;
    toAllJSON({ t: "live", live: true });
    tellSender();
    if (lastScenes) sendJSON(ws, lastScenes);

    ws.on("message", (data, isBinary) => {
      if (!isBinary) {
        let m; try { m = JSON.parse(data); } catch { return; }
        if (m.t === "ping") sendJSON(ws, { t: "pong", ts: m.ts });
        if (m.t === "tele") { m.at = Date.now(); lastTele = m; toAllJSON(m); }
        if (m.t === "end") { endedOnPurpose = true; }
        if (m.t === "showstatus") { showStatus = !!m.on; toAllJSON({ t: "showstatus", on: showStatus }); }
        if (m.t === "steady") { steady = !!m.on; toAllJSON({ t: "steady", on: steady }); }
        if (m.t === "scene" && typeof m.id === "string") toAllJSON({ t: "scene", id: m.id.slice(0, 64) });
        return;
      }
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      const type = buf[0];
      const key = (buf[1] & 1) === 1;
      if (type === T_VCONF) { lastVideoConfig = buf; for (const v of viewers) v.needKey = true; }
      if (type === T_ACONF) lastAudioConfig = buf;
      for (const v of viewers) forward(v, buf, type, key);
    });
    ws.on("close", () => {
      if (sender !== ws) return;
      sender = null;
      toAllJSON({ t: "live", live: false, reason: endedOnPurpose ? "ended" : "lost" });
    });
    return;
  }

  // watcher
  ws.needKey = true;
  ws.caps = null;
  viewers.add(ws);
  sendJSON(ws, { t: "live", live: !!sender, reason: endedOnPurpose ? "ended" : "lost" });
  sendJSON(ws, { t: "showstatus", on: showStatus });
  sendJSON(ws, { t: "steady", on: steady });
  if (lastTele) sendJSON(ws, lastTele);
  if (lastVideoConfig) ws.send(lastVideoConfig);
  if (lastAudioConfig) ws.send(lastAudioConfig);
  sendJSON(sender, { t: "keyframe" });
  tellSender();

  ws.on("message", (data, isBinary) => {
    if (isBinary) return;
    let m; try { m = JSON.parse(data); } catch { return; }
    if (m.t === "caps" && Array.isArray(m.caps)) { ws.caps = m.caps.map(String).slice(0, 10); tellSender(); }
    if (m.t === "keyframe") sendJSON(sender, { t: "keyframe" });
    if (m.t === "scenes" && Array.isArray(m.list)) {
      lastScenes = { t: "scenes", list: m.list.slice(0, 40).map((s) => ({ id: String(s.id).slice(0, 64), name: String(s.name).slice(0, 60), current: !!s.current })) };
      sendJSON(sender, lastScenes);
      for (const c of statusers) sendJSON(c, lastScenes);
    }
    if (m.t === "vstats") {
      lastViewerStats = { t: "vstats", fps: Number(m.fps) || 0, buffering: !!m.buffering, meld: !!m.meld, at: Date.now() };
      sendJSON(sender, lastViewerStats);
      for (const c of statusers) sendJSON(c, lastViewerStats);
    }
  });
  ws.on("close", () => { viewers.delete(ws); tellSender(); });
}

function forward(v, buf, type, key) {
  if (v.readyState !== 1) return;
  if (type === T_VCHUNK) {
    // If a watcher falls behind, drop video until the next keyframe so delay never builds up.
    if (v.bufferedAmount > 1.5 * 1024 * 1024) { v.needKey = true; return; }
    if (v.needKey) {
      if (!key) return;
      v.needKey = false;
    }
  }
  if (type === T_ACHUNK && v.bufferedAmount > 2 * 1024 * 1024) return;
  v.send(buf);
}

// Drop dead connections (phone lost signal, etc).
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  }
}, 10000);

server.listen(PORT, () => console.log(`solocam on :${PORT}`));
