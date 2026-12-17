// End-to-end checks of bridge.mjs: runs the real process on free ports.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import dgram from "node:dgram";
import net from "node:net";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { encodeMessage } from "../osc.mjs";

const BRIDGE = fileURLToPath(new URL("../bridge.mjs", import.meta.url));
const procs = [];
const killAll = () => procs.forEach((p) => p.exitCode === null && p.kill());
after(killAll);
process.on("exit", killAll);                     // also when the run is cut short, so no bridge is left behind
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(sig, () => { killAll(); process.exit(1); });

const freeTcpPort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const boundUdp = () => new Promise((resolve) => {
  const s = dgram.createSocket("udp4");
  s.bind(0, "127.0.0.1", () => resolve(s));
});
const freeUdpPort = async () => { const s = await boundUdp(); const { port } = s.address(); await new Promise((r) => s.close(r)); return port; };

async function startBridge(env = {}) {
  const port = await freeTcpPort();
  const oscPort = env.OSC_PORT ?? (await freeUdpPort());
  const p = spawn(process.execPath, [BRIDGE], {
    env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", OSC_HOST: "127.0.0.1", OSC_PORT: String(oscPort), SYNDICATE_PORT: "9", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  procs.push(p);
  let log = "";
  p.stdout.on("data", (d) => { log += d; });
  p.stderr.on("data", (d) => { log += d; });
  const exited = new Promise((r) => p.on("exit", (code) => r(code)));
  await waitFor(async () => (await fetch(`http://127.0.0.1:${port}/health`).catch(() => null)) !== null);
  return { p, port, oscPort, exited, log: () => log, health: () => fetch(`http://127.0.0.1:${port}/health`) };
}

async function waitFor(check, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await check()) return; await new Promise((r) => setTimeout(r, 50)); }
  throw new Error("timed out");
}

test("a client sending a malformed WebSocket frame is dropped; the bridge keeps running", async () => {
  const b = await startBridge();
  const s = net.connect(b.port, "127.0.0.1");
  s.on("error", () => {});
  await new Promise((r) => s.on("connect", r));
  s.write("GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n");
  await new Promise((r) => s.once("data", r));                   // 101 Switching Protocols
  s.write(Buffer.from([0x81, 0x02, 0x68, 0x69]));                // text frame without the mask clients must set
  await new Promise((r) => s.on("close", r));                    // the bridge hangs up on that client ...
  await waitFor(() => b.log().includes("[ws] dropped"));
  assert.equal(b.p.exitCode, null);                              // ... and stays up
  const ws = new WebSocket(`ws://127.0.0.1:${b.port}`);
  await new Promise((resolve, reject) => { ws.on("open", resolve); ws.on("error", reject); });
  ws.close();
});

test("an OSC port that is taken shows in /health, and the bridge binds it once it is free", async () => {
  const squatter = await boundUdp();
  const oscPort = squatter.address().port;
  const b = await startBridge({ OSC_PORT: String(oscPort), OSC_RETRY_S: "0.2" });
  await waitFor(async () => (await b.health()).status === 503);
  const down = await (await b.health()).json();
  assert.equal(down.ok, false);
  assert.equal(down.syndicate.osc.state, "error");
  assert.equal(down.syndicate.osc.code, "EADDRINUSE");
  assert.equal(down.syndicate.osc.address, `127.0.0.1:${oscPort}`);
  assert.equal((b.log().match(/is taken/g) || []).length, 1);   // retries don't repeat the message

  await new Promise((r) => squatter.close(r));
  await waitFor(async () => (await b.health()).status === 200);
  const up = await (await b.health()).json();
  assert.equal(up.ok, true);
  assert.equal(up.syndicate.osc.state, "listening");
  assert.match(b.log(), /now listening for OSC feedback/);
});

test("the HTTP port being taken exits with a clear message instead of a stack trace", async () => {
  const b = await startBridge();
  const c = spawn(process.execPath, [BRIDGE], { env: { ...process.env, PORT: String(b.port), HOST: "127.0.0.1", OSC_PORT: String(await freeUdpPort()) } });
  let err = "";
  c.stderr.on("data", (d) => { err += d; });
  const code = await new Promise((r) => c.on("exit", r));
  assert.equal(code, 1);
  assert.match(err, new RegExp(`port ${b.port} is taken`));
  assert.doesNotMatch(err, /Unhandled 'error' event/);
});

for (const bad of ["abc", "1.5", "-1"]) {
  test(`FADER_THRESHOLD=${bad} falls back to 0.02, so decks with Volume feedback still go on air`, async () => {
    const b = await startBridge({ FADER_THRESHOLD: bad });
    assert.match(b.log(), /FADER_THRESHOLD=.* using 0\.02/);
    const ws = new WebSocket(`ws://127.0.0.1:${b.port}`);
    const got = [];
    ws.on("message", (d) => got.push(JSON.parse(d)));
    await new Promise((r) => ws.on("open", r));
    const tx = dgram.createSocket("udp4");
    for (const [addr, args] of [
      ["/Syndicate/Mixer/CH1/Volume", [0.8]],
      ["/Syndicate/Deck/1/TrackInfo", ["Title", "Artist", "8A", 128.0, 360.0, 192, 768, "track"]],
      ["/Syndicate/Deck/1/Playing", [1]],
    ]) await new Promise((r) => tx.send(encodeMessage(addr, args), b.oscPort, "127.0.0.1", r));
    await waitFor(() => got.some((m) => m.type === "nowPlaying"));
    assert.equal(got.find((m) => m.type === "nowPlaying").title, "Title");
    tx.close(); ws.close();
  });
}

test("POST /event limits the body to 2 MB counted in bytes, and relays multi-byte text intact", async () => {
  const b = await startBridge();
  const post = (body) => fetch(`http://127.0.0.1:${b.port}/event`, { method: "POST", headers: { "Content-Type": "application/json" }, body })
    .then((r) => r.status, () => "connection closed");
  // 1.5 M characters but 4.5 MB: a character count would let this through
  assert.equal(await post(JSON.stringify({ type: "x", pad: "€".repeat(1_500_000) })), 413);

  const ws = new WebSocket(`ws://127.0.0.1:${b.port}`);
  const got = [];
  ws.on("message", (d) => got.push(JSON.parse(d)));
  await new Promise((r) => ws.on("open", r));
  const text = "Ünïcødé 🔥 " + "€".repeat(600_000);              // ~1.8 MB, so it arrives in many chunks
  assert.equal(await post(JSON.stringify({ type: "alert", text })), 204);
  await waitFor(() => got.length > 0);
  assert.equal(got[0].text, text);
  ws.close();
});

test("?mode=multi overlays get decks snapshots; single (default) overlays don't", async () => {
  const b = await startBridge();
  const connect = async (query) => {
    const ws = new WebSocket(`ws://127.0.0.1:${b.port}/${query}`);
    const got = [];
    ws.on("message", (d) => got.push(JSON.parse(d)));
    await new Promise((r) => ws.on("open", r));
    return { ws, got };
  };
  const single = await connect(""), multi = await connect("?mode=multi"), odd = await connect("?mode=wall");
  const tx = dgram.createSocket("udp4");
  for (const [addr, args] of [
    ["/Syndicate/Deck/1/TrackInfo", ["Title", "Artist", "8A", 128.0, 360.0, 192, 768, "track"]],
    ["/Syndicate/Deck/1/Playing", [1]],
  ]) await new Promise((r) => tx.send(encodeMessage(addr, args), b.oscPort, "127.0.0.1", r));
  await waitFor(() => multi.got.some((m) => m.type === "decks" && m.decks[0]?.playing));
  await waitFor(() => single.got.some((m) => m.type === "nowPlaying") && odd.got.some((m) => m.type === "nowPlaying"));
  assert.ok(multi.got.some((m) => m.type === "nowPlaying"));           // multi gets the single-deck messages too
  assert.ok(!single.got.some((m) => m.type === "decks"));
  assert.ok(!odd.got.some((m) => m.type === "decks"));                 // unknown mode falls back to single
  assert.match(b.log(), /unknown mode "wall"/);

  const health = await (await b.health()).json();
  assert.deepEqual(health.modes, { single: 2, multi: 1 });

  const late = await connect("?mode=multi");                          // a reconnecting overlay gets the last snapshot
  await waitFor(() => late.got.some((m) => m.type === "decks"));
  [single, multi, odd, late].forEach((c) => c.ws.close()); tx.close();
});

test("serves the two example overlays, and nothing else from disk", async () => {
  const b = await startBridge();
  const get = (path) => fetch(`http://127.0.0.1:${b.port}${path}`);
  for (const name of ["single", "multi"]) {
    const r = await get(`/examples/${name}.html?transparent`);         // query strings are fine
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type"), /^text\/html/);
    assert.match(await r.text(), /<title>Bridge example/);
  }
  for (const path of ["/examples/", "/examples/other.html", "/bridge.mjs", "/examples/../package.json", "/examples/%2e%2e/package.json"])
    assert.equal((await get(path)).status, 404, path);
});

test("an overlay that connects mid-track gets the current elapsed time right away", async () => {
  const b = await startBridge();
  const tx = dgram.createSocket("udp4");
  for (const [addr, args] of [
    ["/Syndicate/Deck/1/TrackInfo", ["Title", "Artist", "8A", 128.0, 360.0, 192, 768, "track"]],
    ["/Syndicate/Deck/1/Playing", [1]],                               // on air: nowPlaying stored with elapsed 0
    ["/Syndicate/Deck/1/Position", [100.5]],
  ]) await new Promise((r) => tx.send(encodeMessage(addr, args), b.oscPort, "127.0.0.1", r));
  tx.close();
  await waitFor(async () => (await (await b.health()).json()).nowPlaying !== null);
  await new Promise((r) => setTimeout(r, 200));
  const ws = new WebSocket(`ws://127.0.0.1:${b.port}`);
  const got = [];
  ws.on("message", (d) => got.push(JSON.parse(d)));
  await waitFor(() => got.some((m) => m.type === "progress"));
  assert.deepEqual(got.slice(0, 2).map((m) => m.type), ["nowPlaying", "progress"]);
  assert.ok(got[1].elapsed >= 100.5 && got[1].elapsed < 103, `elapsed ${got[1].elapsed}`);
  ws.close();
});
