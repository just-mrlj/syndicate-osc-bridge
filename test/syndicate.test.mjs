// node --test test/   (npm test)
import assert from "node:assert/strict";
import { test } from "node:test";
import { decodePacket, encodeMessage } from "../osc.mjs";
import { SyndicateState, parseTrackInfo } from "../syndicate.mjs";

// Packets built by python-osc 1.10.3 (an independent OSC implementation), as hex.
const FX = {
  trackinfo: "2f53796e6469636174652f4465636b2f322f547261636b496e666f002c737373666669697300000054656e20284f726967696e616c20436c7562204d69782900c39c6ec3af63c3b864c3a9204172746973740000416d00004300000043b80052000000c400000310747261636b000000",
  playing: "2f53796e6469636174652f4465636b2f322f506c6179696e670000002c69000000000001",
  clock: "2f53796e6469636174652f4865616465722f436c6f636b002c69000000000003",
  mixed: "2f782f7479706573000000002c544664686273003ff800000000000000000100000000000000000301020300656e6400",
  bundle: "2362756e646c65000000000000000001000000202f53796e6469636174652f4865616465722f42504d0000002c66000042fd0000000000342362756e646c65000000000000000001000000202f53796e6469636174652f4465636b2f312f42504d0000002c66000042f80000",
};
const hex = (h) => Buffer.from(h, "hex");

test("decodes python-osc messages", () => {
  const [ti] = decodePacket(hex(FX.trackinfo));
  assert.equal(ti.address, "/Syndicate/Deck/2/TrackInfo");
  assert.equal(ti.args[0], "Ten (Original Club Mix)");
  assert.equal(ti.args[1], "Ünïcødé Artist");
  assert.equal(ti.args[3], 128);
  assert.ok(Math.abs(ti.args[4] - 368.0025) < 1e-3);
  assert.deepEqual(ti.args.slice(5), [196, 784, "track"]);
  assert.deepEqual(decodePacket(hex(FX.playing)), [{ address: "/Syndicate/Deck/2/Playing", args: [1] }]);
  assert.deepEqual(decodePacket(hex(FX.clock)), [{ address: "/Syndicate/Header/Clock", args: [3] }]);
  const [m] = decodePacket(hex(FX.mixed));
  assert.deepEqual(m.args.slice(0, 4), [true, false, 1.5, 2 ** 40]);
  assert.deepEqual([...m.args[4]], [1, 2, 3]);
  assert.equal(m.args[5], "end");
});

test("decodes nested bundles in order", () => {
  assert.deepEqual(decodePacket(hex(FX.bundle)), [
    { address: "/Syndicate/Header/BPM", args: [126.5] },
    { address: "/Syndicate/Deck/1/BPM", args: [124] },
  ]);
});

test("rejects malformed packets", () => {
  assert.throws(() => decodePacket(Buffer.from("nope\0\0\0\0")));
  assert.throws(() => decodePacket(hex(FX.playing).subarray(0, 30)));
});

test("encodes the Resend request byte-for-byte like python-osc", () => {
  // python-osc: OscMessageBuilder("/Syndicate/Feedback/Resend").add_arg(1)
  assert.equal(encodeMessage("/Syndicate/Feedback/Resend", [1]).toString("hex"),
    "2f53796e6469636174652f466565646261636b2f526573656e6400002c69000000000001");
});

test("parseTrackInfo", () => {
  assert.equal(parseTrackInfo(["", "", "", 0, 0, 0, 0, "empty"]), null);
  assert.equal(parseTrackInfo(["", "", "", 0, 0, 0, 0, "track"]), null);
  assert.deepEqual(parseTrackInfo(["T", "A", "Fm", 127.996, 300.5, 160, 640, "track"]),
    { title: "T", artist: "A", key: "Fm", bpm: 128, length: 300.5, bars: 160, beats: 640, type: "track" });
});

function rig(opts = {}) {
  const out = [];
  let t = 0;
  let timers = [];                                               // fake setTimeout: [due, fn]
  const s = new SyndicateState({
    emit: (m) => out.push(m), now: () => t,
    schedule: (fn, ms) => { const timer = [t + ms, fn]; timers.push(timer); return timer; },
    cancel: (timer) => { timers = timers.filter((x) => x !== timer); },
    ...opts,
  });
  const tick = (ms) => {
    t += ms;
    for (const timer of timers.filter(([due]) => due <= t)) { timers = timers.filter((x) => x !== timer); timer[1](); }
  };
  const send = (addr, ...args) => s.handle("192.168.1.50", addr, args);
  const track = (n, title, artist = "Artist", bpm = 128) => send(`/Syndicate/Deck/${n}/TrackInfo`, title, artist, "Am", bpm, 300, 160, 640, "track");
  const np = () => out.filter((m) => m.type === "nowPlaying").map((m) => `${m.deck}:${m.title}`);
  return { s, out, send, track, tick, np };
}

test("a deck becomes now playing when it plays a track", () => {
  const r = rig();
  r.track(1, "First");
  assert.deepEqual(r.np(), []);                                  // loaded but not playing
  r.send("/Syndicate/Deck/1/Playing", 1);
  assert.deepEqual(r.np(), ["1:First"]);
  r.send("/Syndicate/Deck/1/Playing", 1);                        // repeat: no duplicate
  assert.deepEqual(r.np(), ["1:First"]);
});

test("addresses are case-insensitive, like Syndicate's", () => {
  const r = rig();
  r.send("/syndicate/deck/3/trackinfo", "Lower", "a", "Am", 120, 1, 1, 4, "track");
  r.send("/SYNDICATE/DECK/3/PLAYING", 1);
  assert.deepEqual(r.np(), ["3:Lower"]);
});

test("with Volume feedback, a deck cueing with its fader down does not take over", () => {
  const r = rig();
  r.send("/Syndicate/Mixer/CH1/Volume", 1);
  r.send("/Syndicate/Mixer/CH2/Volume", 0);
  r.track(1, "Outgoing"); r.send("/Syndicate/Deck/1/Playing", 1);
  r.track(2, "Incoming"); r.send("/Syndicate/Deck/2/Playing", 1);      // in the headphones
  assert.deepEqual(r.np(), ["1:Outgoing"]);
  r.send("/Syndicate/Mixer/CH2/Volume", 0.5);                          // fader up: the mix starts
  assert.deepEqual(r.np(), ["1:Outgoing", "2:Incoming"]);
  r.send("/Syndicate/Mixer/CH1/Volume", 0);                            // outgoing faded out: nothing new
  r.send("/Syndicate/Deck/1/Playing", 0);
  assert.deepEqual(r.np(), ["1:Outgoing", "2:Incoming"]);
});

test("without Volume feedback the most recently started deck wins", () => {
  const r = rig();
  r.track(1, "A"); r.send("/Syndicate/Deck/1/Playing", 1);
  r.track(2, "B"); r.send("/Syndicate/Deck/2/Playing", 1);
  r.send("/Syndicate/Deck/2/Playing", 0);                              // B stops: back to A, still playing
  assert.deepEqual(r.np(), ["1:A", "2:B", "1:A"]);
});

test("the last track stays when everything stops; progress says it paused", () => {
  const r = rig();
  r.track(1, "Only"); r.send("/Syndicate/Deck/1/Playing", 1);
  r.send("/Syndicate/Deck/1/Position", 42);
  r.send("/Syndicate/Deck/1/Playing", 0);
  assert.deepEqual(r.np(), ["1:Only"]);
  const last = r.out.filter((m) => m.type === "progress").at(-1);
  assert.equal(last.playing, false);
  assert.equal(last.elapsed, 42);
});

test("an empty TrackInfo or Loaded 0 unloads; a new track on the live deck is announced", () => {
  const r = rig();
  r.track(1, "One"); r.send("/Syndicate/Deck/1/Playing", 1);
  r.track(1, "Two");                                                   // new TrackInfo while playing
  assert.deepEqual(r.np(), ["1:One", "1:Two"]);
  r.send("/Syndicate/Deck/1/TrackInfo", "", "", "", 0, 0, 0, 0, "empty");
  r.send("/Syndicate/Deck/1/Loaded", 0);
  assert.equal(r.s.decks.get("192.168.1.50#1").track, null);
  assert.deepEqual(r.np(), ["1:One", "1:Two"]);                        // keeps showing "Two"
});

test("decks on different Syndicate machines are separate", () => {
  const r = rig();
  r.s.handle("192.168.1.50", "/Syndicate/Deck/1/TrackInfo", ["Host A", "x", "Am", 120, 1, 1, 4, "track"]);
  r.s.handle("192.168.1.51", "/Syndicate/Deck/1/TrackInfo", ["Host B", "x", "Am", 120, 1, 1, 4, "track"]);
  r.s.handle("192.168.1.51", "/Syndicate/Deck/1/Playing", [1]);
  assert.deepEqual(r.out.filter((m) => m.type === "nowPlaying").map((m) => `${m.host}:${m.title}`), ["192.168.1.51:Host B"]);
});

test("master clock -> beat, master BPM -> tempo", () => {
  const r = rig();
  r.send("/Syndicate/Header/BPM", 126.4999);
  r.send("/Syndicate/Header/BPM", 126.5);                              // < 0.05 change: no second tempo
  r.send("/Syndicate/Header/Clock", 1);
  r.send("/Syndicate/Header/Clock", 9);                                // out of range: ignored
  assert.deepEqual(r.out, [{ type: "tempo", bpm: 126.5 }, { type: "beat", bpm: 126.5, beatInBar: 1 }]);
});

test("without the master clock the now-playing deck's BPM drives the tempo", () => {
  const r = rig();
  r.track(1, "T", "A", 140); r.send("/Syndicate/Deck/1/Playing", 1);
  r.send("/Syndicate/Deck/1/BPM", 141.2);
  assert.deepEqual(r.out.filter((m) => m.type === "tempo").map((m) => m.bpm), [140, 141.2]);
});

test("elapsed time runs on while playing", () => {
  const r = rig();
  r.track(1, "T"); r.send("/Syndicate/Deck/1/Position", 10);
  r.tick(2500);
  r.send("/Syndicate/Deck/1/Playing", 1);
  const np = r.out.find((m) => m.type === "nowPlaying");
  assert.equal(np.elapsed, 10);                                        // paused until now
  r.tick(1500);
  assert.equal(r.s.elapsed(r.s.decks.get("192.168.1.50#1")), 11.5);
  r.send("/Syndicate/Deck/1/Playing", 0);                              // pausing keeps the time played
  r.tick(5000);
  const progress = r.out.filter((m) => m.type === "progress").at(-1);
  assert.equal(progress.playing, false);
  assert.equal(progress.elapsed, 11.5);
  assert.equal(r.s.elapsed(r.s.decks.get("192.168.1.50#1")), 11.5);
});

test("a MIDI clip deck never becomes now playing", () => {
  const r = rig();
  r.track(1, "Song"); r.send("/Syndicate/Deck/1/Playing", 1);
  r.send("/Syndicate/Deck/2/TrackInfo", "Bassline", "", "", 128, 16, 4, 16, "clip");
  r.send("/Syndicate/Deck/2/Playing", 1);
  assert.deepEqual(r.np(), ["1:Song"]);
  r.send("/Syndicate/Deck/1/Playing", 0);                              // only the clip plays now: still "Song"
  assert.deepEqual(r.np(), ["1:Song"]);
});

test("once another item is loaded on the shown deck, its progress isn't sent under the old title", () => {
  const r = rig();
  r.track(1, "Song"); r.send("/Syndicate/Deck/1/Playing", 1);
  r.send("/Syndicate/Deck/1/Playing", 0);
  r.send("/Syndicate/Deck/1/TrackInfo", "Bassline", "", "", 128, 16, 4, 16, "clip");
  const before = r.out.filter((m) => m.type === "progress").length;
  r.send("/Syndicate/Deck/1/Playing", 1);
  r.tick(2000); r.send("/Syndicate/Deck/1/Position", 3);
  assert.equal(r.out.filter((m) => m.type === "progress").length, before);
  assert.deepEqual(r.np(), ["1:Song"]);
});

test("decks: a snapshot of every deck, sent at once on load / play / on-air changes", () => {
  const r = rig();
  r.send("/Syndicate/Mixer/CH1/Volume", 1);
  r.tick(1000);
  r.track(1, "One"); r.send("/Syndicate/Deck/1/Playing", 1);
  r.track(2, "Two", "B", 140);
  const last = r.out.filter((m) => m.type === "decks").at(-1);
  assert.deepEqual(last.decks, [
    { host: "192.168.1.50", deck: 1, type: "track", loaded: true, title: "One", artist: "Artist", key: "Am", bpm: 128,
      duration: 300, elapsed: null, playing: true, volume: 1, nowPlaying: true },
    { host: "192.168.1.50", deck: 2, type: "track", loaded: true, title: "Two", artist: "B", key: "Am", bpm: 140,
      duration: 300, elapsed: null, playing: false, volume: null, nowPlaying: false },
  ]);
});

test("decks: fader moves are rate-limited, and the final value always follows", () => {
  const r = rig();
  r.track(1, "One"); r.send("/Syndicate/Deck/1/Playing", 1);          // urgent: sent at t=0
  const decks = () => r.out.filter((m) => m.type === "decks");
  const n = decks().length;
  for (const v of [0.9, 0.8, 0.7, 0.6]) { r.tick(20); r.send("/Syndicate/Mixer/CH1/Volume", v); }
  assert.equal(decks().length, n);                                     // within 250 ms: held back
  r.tick(170);                                                         // t=250: one snapshot with the latest value
  assert.equal(decks().length, n + 1);
  assert.equal(decks().at(-1).decks[0].volume, 0.6);
  r.tick(1000);
  assert.equal(decks().length, n + 1);                                 // nothing new: nothing sent
});

test("decks: a fader move that switches the on-air deck is sent at once", () => {
  const r = rig();
  r.send("/Syndicate/Mixer/CH1/Volume", 1); r.send("/Syndicate/Mixer/CH2/Volume", 0);
  r.track(1, "One"); r.send("/Syndicate/Deck/1/Playing", 1);
  r.track(2, "Two"); r.send("/Syndicate/Deck/2/Playing", 1);
  r.tick(10);
  r.send("/Syndicate/Mixer/CH2/Volume", 0.5);
  const last = r.out.at(-1);
  assert.equal(last.type, "decks");
  assert.deepEqual(last.decks.map((d) => d.nowPlaying), [false, true]);
});

test("a deck that runs without TrackInfo gets its state re-requested, once the burst has had time to arrive", () => {
  const asked = [];
  const r = rig({ requestResend: (h) => asked.push(h) });
  r.send("/Syndicate/Deck/1/Playing", 1);                              // TrackInfo follows shortly: no request
  r.tick(500); r.track(1, "One");
  r.send("/Syndicate/Deck/2/Playing", 1); r.send("/Syndicate/Deck/2/BPM", 144);   // deck 2's TrackInfo got lost
  r.send("/Syndicate/Mixer/CH4/Volume", 0);                            // an empty deck with only a fader: not missing
  r.tick(1999);
  assert.deepEqual(asked, []);
  r.tick(1);
  assert.deepEqual(asked, ["192.168.1.50"]);
  r.track(2, "Two");                                                   // the resend brought it
  r.tick(10_000);
  assert.deepEqual(asked, ["192.168.1.50"]);
  assert.deepEqual(r.s.deckList().map((d) => d.title), ["One", "Two", null]);
});

test("resend requests stop after maxRepairs until TrackInfo arrives again", () => {
  const asked = [], logs = [];
  const r = rig({ requestResend: (h) => asked.push(h), log: (l) => logs.push(l) });
  r.send("/Syndicate/Deck/1/Playing", 1);
  for (let i = 0; i < 10; i++) { r.send("/Syndicate/Deck/1/Position", i); r.tick(2000); }
  assert.equal(asked.length, 3);                                       // TrackInfo subscription off: give up
  assert.ok(logs.some((l) => l.includes("TrackInfo subscription")));
  r.track(1, "One");                                                   // works again: counter resets
  r.send("/Syndicate/Deck/2/Loaded", 1);
  r.tick(2000);
  assert.equal(asked.length, 4);
});

test("an unloaded deck isn't treated as missing its TrackInfo", () => {
  const asked = [];
  const r = rig({ requestResend: (h) => asked.push(h) });
  r.send("/Syndicate/Deck/1/BPM", 128);
  r.send("/Syndicate/Deck/1/Loaded", 0);
  r.tick(5000);
  assert.deepEqual(asked, []);
});
