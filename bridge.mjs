// Syndicate OSC Bridge
// - Listens for Syndicate's OSC feedback (UDP :9096) and pushes nowPlaying / tempo / beat / progress
//   to every overlay connected on ws://HOST:PORT; overlays connected on ws://HOST:PORT/?mode=multi also get
//   "decks", a snapshot of every deck
// - Relays any JSON POSTed to http://HOST:PORT/event (Streamer.bot, curl, scripts, ...)
//
//   npm install && npm start                          # Syndicate + relay
//   npm start -- 192.168.1.50 192.168.1.51            # also ask these Syndicate machines to resend their state now
//   npm run relay                                     # relay only
//   PORT=8787 HOST=127.0.0.1 OSC_PORT=9096 SYNDICATE_PORT=9090 npm start

import dgram from "node:dgram";
import { readFile } from "node:fs/promises";
import http from "node:http";
import { WebSocketServer } from "ws";
import { decodePacket, encodeMessage } from "./osc.mjs";
import { SyndicateState } from "./syndicate.mjs";

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const opt = (name, def) => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] ? argv[i + 1] : def; };

const PORT = Number(process.env.PORT) || 8787;
const HOST = process.env.HOST || "127.0.0.1";
const OSC_PORT = Number(opt("--osc-port", process.env.OSC_PORT)) || 9096;
const OSC_HOST = process.env.OSC_HOST || "0.0.0.0";
const SYNDICATE_PORT = Number(opt("--syndicate-port", process.env.SYNDICATE_PORT)) || 9090;
const FADER_THRESHOLD = faderThreshold(process.env.FADER_THRESHOLD);
const OSC_RETRY_MS = (Number(process.env.OSC_RETRY_S) > 0 ? Number(process.env.OSC_RETRY_S) : 10) * 1000;
const NO_SYNDICATE = flag("--no-syndicate");
const valued = new Set(["--osc-port", "--syndicate-port"]);
const SYNDICATE_HOSTS = [
  ...argv.filter((a, i) => !a.startsWith("--") && !valued.has(argv[i - 1])),
  ...(process.env.SYNDICATE_HOSTS || "").split(",").map((s) => s.trim()).filter(Boolean),
];

// A threshold that isn't a number from 0 up to (not including) 1 would stop every deck with Volume feedback from
// ever counting as audible (NaN compares false, and no fader goes above 1), so fall back to the default.
function faderThreshold(raw, def = 0.02) {
  if (raw === undefined || raw.trim() === "") return def;
  const v = Number(raw);
  if (Number.isFinite(v) && v >= 0 && v < 1) return v;
  console.warn(`[bridge] FADER_THRESHOLD=${JSON.stringify(raw)} is not a number from 0 to below 1; using ${def}`);
  return def;
}

// ---------------------------------------------------------------- relay server
let lastNowPlaying = null;
let lastTempo = null;
let lastDecks = null;
const EXAMPLES = new Set(["/examples/single.html", "/examples/multi.html"]);

const server = http.createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
  if (req.method === "OPTIONS") return res.writeHead(204).end();

  if (req.method === "GET" && req.url === "/health") {
    // 503 while the OSC port isn't bound, so an uptime monitor notices without parsing the body
    const ok = NO_SYNDICATE || oscStatus.state === "listening";
    res.writeHead(ok ? 200 : 503, { "Content-Type": "application/json" });
    const modes = { single: 0, multi: 0 };
    for (const c of wss.clients) modes[c.mode]++;
    return res.end(JSON.stringify({ ok, clients: wss.clients.size, modes, nowPlaying: lastNowPlaying, syndicate: syndicateHealth() }));
  }

  // the two example overlays; served from here they connect back to this bridge without any ?ws=
  const path = new URL(req.url, "http://bridge").pathname;
  if (req.method === "GET" && EXAMPLES.has(path)) {
    readFile(new URL(`.${path}`, import.meta.url)).then(
      (html) => res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" }).end(html),
      () => res.writeHead(404).end("not found"),
    );
    return;
  }

  if (req.method === "POST" && req.url === "/event") {
    // count raw bytes: after UTF-8 decoding one character can be up to 4 bytes, so a character count lets bigger bodies through
    const chunks = [];
    let bytes = 0;
    req.on("data", (chunk) => {
      if (res.headersSent) return;
      bytes += chunk.length;
      if (bytes > 2_000_000) { res.writeHead(413).end("too large"); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on("end", () => {
      let msgs;
      try { msgs = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return res.writeHead(400).end("invalid JSON"); }
      msgs = Array.isArray(msgs) ? msgs : [msgs];
      if (!msgs.every((m) => m && typeof m.type === "string")) return res.writeHead(400).end('every message needs a "type"');
      msgs.forEach(broadcast);
      res.writeHead(204).end();
    });
    return;
  }

  res.writeHead(404).end("not found");
});

const wss = new WebSocketServer({ server });
// ws re-emits the HTTP server's errors here; without a listener they crash with a bare stack trace
wss.on("error", (e) => {
  console.error(`[bridge] HTTP/WebSocket server error: ${e.message}`);
  if (e.code === "EADDRINUSE") console.error(`[bridge] port ${PORT} is taken: stop the other process or set PORT`);
  process.exit(1);
});
// Each overlay picks its mode when it connects: ws://host:port/?mode=multi
//   single (default): nowPlaying / progress / tempo / beat for the one on-air deck, plus everything POSTed
//   multi:            all of that, plus "decks" snapshots of every deck
wss.on("connection", (ws, req) => {
  const from = req.socket.remoteAddress;
  // a client that breaks the protocol (bad frame, oversized message, ...) makes ws emit "error" on its socket;
  // unhandled, that would take the whole bridge down. ws closes that connection by itself.
  ws.on("error", (e) => console.warn(`[ws] dropped ${from}: ${e.message}`));
  const asked = new URL(req.url, "http://bridge").searchParams.get("mode");
  ws.mode = asked === "multi" ? "multi" : "single";
  if (asked !== null && asked !== ws.mode) console.warn(`[ws] ${from} asked for unknown mode ${JSON.stringify(asked)}; using single`);
  console.log(`[ws] ${ws.mode}-deck overlay connected from ${from} (${wss.clients.size} total)`);
  if (lastNowPlaying) ws.send(JSON.stringify(lastNowPlaying));
  // the stored nowPlaying has the elapsed time from when the track went on air: bring it up to date
  const progress = lastNowPlaying?.source === "SYNDICATE" && syndicate.currentProgress();
  if (progress) ws.send(JSON.stringify(progress));
  if (lastTempo) ws.send(JSON.stringify(lastTempo));
  if (ws.mode === "multi" && lastDecks) ws.send(JSON.stringify(lastDecks));
});

function broadcast(msg) {
  if (msg.type === "nowPlaying") lastNowPlaying = msg;
  if (msg.type === "tempo") lastTempo = msg;
  if (msg.type === "decks") lastDecks = msg;
  const data = JSON.stringify(msg);
  for (const c of wss.clients) {
    if (c.readyState !== 1 || (msg.type === "decks" && c.mode !== "multi")) continue;
    c.send(data);
  }
}

server.listen(PORT, HOST, () => {
  console.log(`[bridge] overlays: ws://${HOST}:${PORT}   events: POST http://${HOST}:${PORT}/event   health: GET /health`);
  console.log(`[bridge] examples: http://${HOST}:${PORT}/examples/single.html   http://${HOST}:${PORT}/examples/multi.html`);
});

// ---------------------------------------------------------------- Syndicate OSC
const hosts = new Map();          // source IP -> { packets, lastAt }
const syndicate = new SyndicateState({
  emit: broadcast,
  faderThreshold: FADER_THRESHOLD,
  requestResend: (ip) => requestResend(ip),   // decks whose TrackInfo got lost on the way
  log: (line) => console.log("[syndicate]", line),
});
let sock = null;                   // the bound UDP socket, or null while it isn't bound
// state: "starting" | "listening" | "error"; since: when it entered that state
let oscStatus = { state: "starting", since: new Date().toISOString() };

function syndicateHealth() {
  if (NO_SYNDICATE) return { enabled: false };
  return {
    enabled: true,
    osc: { address: `${OSC_HOST}:${OSC_PORT}`, ...oscStatus },
    hosts: Object.fromEntries([...hosts].map(([ip, h]) => [ip, { packets: h.packets, lastSeenMsAgo: Date.now() - h.lastAt }])),
    decks: syndicate.deckList().map((d) => ({
      host: d.host, deck: d.deck, type: d.type, playing: d.playing, volume: d.volume, bpm: d.bpm,
      track: d.loaded ? `${d.artist ?? ""} - ${d.title}` : null, nowPlaying: d.nowPlaying,
    })),
  };
}

function requestResend(ip) {
  if (!sock) return;
  const pkt = encodeMessage("/Syndicate/Feedback/Resend", [1]);
  sock.send(pkt, SYNDICATE_PORT, ip, (err) => {
    if (err) console.warn(`[syndicate] resend request to ${ip}:${SYNDICATE_PORT} failed: ${err.message}`);
    else console.log(`[syndicate] asked ${ip}:${SYNDICATE_PORT} to resend its state`);
  });
}

function onOscMessage(buf, rinfo) {
  let msgs;
  try { msgs = decodePacket(buf); }
  catch (e) { console.warn(`[syndicate] bad OSC packet from ${rinfo.address}: ${e.message}`); return; }
  let h = hosts.get(rinfo.address);
  if (!h) {
    h = { packets: 0, lastAt: 0 };
    hosts.set(rinfo.address, h);
    console.log(`[syndicate] feedback from ${rinfo.address}`);
    if (!SYNDICATE_HOSTS.includes(rinfo.address)) requestResend(rinfo.address);   // fill in decks that loaded before we started
  }
  h.packets++; h.lastAt = Date.now();
  for (const m of msgs) syndicate.handle(rinfo.address, m.address, m.args);
}

// Bind the feedback port; if that fails (port taken, interface missing, ...) report it in /health and keep
// retrying, so the bridge picks the port up by itself once the other listener goes away.
function startOsc() {
  const s = dgram.createSocket({ type: "udp4" });   // no reuseAddr: a second listener on the port must fail loudly, not split the packets
  s.on("message", onOscMessage);
  s.on("error", (e) => {
    const repeat = oscStatus.state === "error" && oscStatus.code === (e.code ?? null);
    if (!repeat) {
      console.error(`[syndicate] OSC socket error: ${e.message}; retrying every ${OSC_RETRY_MS / 1000} s`);
      if (e.code === "EADDRINUSE") console.error(`[syndicate] port ${OSC_PORT} is taken: close the other feedback listener (a test script, a second bridge, ...) or set OSC_PORT`);
      oscStatus = { state: "error", since: new Date().toISOString() };
    }
    oscStatus = { ...oscStatus, code: e.code ?? null, error: e.message, retryInS: OSC_RETRY_MS / 1000 };
    if (sock === s) sock = null;
    try { s.close(); } catch { /* never bound: nothing to close */ }
    setTimeout(startOsc, OSC_RETRY_MS).unref();
  });
  s.bind(OSC_PORT, OSC_HOST, () => {
    sock = s;
    const recovered = oscStatus.state === "error";
    oscStatus = { state: "listening", since: new Date().toISOString() };
    console.log(`[syndicate] ${recovered ? "now " : ""}listening for OSC feedback on udp://${OSC_HOST}:${OSC_PORT}`);
    for (const ip of SYNDICATE_HOSTS) requestResend(ip);
  });
}

if (!NO_SYNDICATE) startOsc();
