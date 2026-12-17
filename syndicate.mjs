// Syndicate OSC feedback -> overlay messages (nowPlaying / tempo / beat / progress).
//
// Feedback Syndicate sends (Settings -> OSC FEEDBACK; addresses are case-insensitive):
//   /Syndicate/Deck/<n>/TrackInfo  title artist key bpm length_s bars beats type   (type "empty" = nothing loaded)
//   /Syndicate/Deck/<n>/Playing    0|1
//   /Syndicate/Deck/<n>/Loaded     0|1
//   /Syndicate/Deck/<n>/BPM        current tempo of the deck
//   /Syndicate/Deck/<n>/Position   playhead in seconds
//   /Syndicate/Mixer/CH<n>/Volume  channel fader of deck n (optional: used to tell "audible" from "cueing")
//   /Syndicate/Header/Clock        master clock beat in the bar, 1-4, once per beat
//   /Syndicate/Header/BPM          master tempo
//
// Now playing = the deck that most recently became audible: playing, with a track that isn't a MIDI clip, and its
// channel fader up (when Volume feedback is on; without it every playing deck counts). Several Syndicate machines
// are kept apart by source address, like decks on different hosts.
//
// Besides the single now-playing deck it emits "decks", a snapshot of every deck, for multi-deck overlays.

const round2 = (n) => Math.round(n * 100) / 100;
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "boolean" ? (v ? 1 : 0) : null);
const truthy = (v) => (typeof v === "boolean" ? v : typeof v === "number" ? v !== 0 : typeof v === "string" ? v !== "" && v !== "0" : false);

export function parseTrackInfo(args) {
  const s = (i) => (typeof args[i] === "string" ? args[i].trim() : "");
  const type = s(7).toLowerCase();
  if (type === "empty") return null;
  const title = s(0), artist = s(1);
  if (!title && !artist) return null;
  const bpm = num(args[3]), length = num(args[4]);
  return {
    title: title || "ID", artist, key: s(2),
    bpm: bpm > 0 ? round2(bpm) : null,
    length: length > 0 ? length : 0,
    bars: num(args[5]) ?? 0, beats: num(args[6]) ?? 0, type,
  };
}

// Deck types (TrackInfo's last argument) that never become now playing: a MIDI clip makes no sound of its own
const NEVER_ON_AIR = new Set(["clip"]);

export class SyndicateState {
  /**
   * @param {object} o
   * @param {(msg: object) => void} o.emit       receives overlay messages
   * @param {number} [o.faderThreshold]          channel Volume above this counts as "fader up"
   * @param {number} [o.decksIntervalMs]         fader / BPM / position changes send "decks" at most this often
   * @param {() => number} [o.now]               clock in ms (tests)
   * @param {(fn: () => void, ms: number) => any} [o.schedule]   setTimeout (tests)
   * @param {(t: any) => void} [o.cancel]        clearTimeout (tests)
   * @param {(host: string) => void} [o.requestResend]   asks a Syndicate machine to send its state again
   * @param {number} [o.repairDelayMs]           how long a deck may run without TrackInfo before asking
   * @param {number} [o.maxRepairs]              resend requests per machine until TrackInfo arrives again
   * @param {(line: string) => void} [o.log]
   */
  constructor({ emit, faderThreshold = 0.02, decksIntervalMs = 250, now = () => Date.now(),
                schedule = (fn, ms) => setTimeout(fn, ms), cancel = (t) => clearTimeout(t),
                requestResend = null, repairDelayMs = 2000, maxRepairs = 3, log = () => {} }) {
    Object.assign(this, { emit, faderThreshold, decksIntervalMs, now, schedule, cancel, requestResend, repairDelayMs, maxRepairs, log });
    this.repairs = new Map();     // host -> { timer, asks }: resend requests for decks whose TrackInfo got lost
    this.lastDecksAt = -Infinity;
    this.decksTimer = null;
    this.decks = new Map();
    this.current = null;          // key of the now-playing deck
    this.sentSig = "";            // what the overlay was last told is playing
    this.masterBpm = 0;
    this.lastTempo = 0;
    this.lastProgressAt = 0;
    this.sentPlaying = null;      // play state the overlay last heard for the current deck
    this.seq = 0;                 // orders "became audible" without relying on clock resolution
  }

  deck(host, n) {
    const key = `${host}#${n}`;
    let d = this.decks.get(key);
    if (!d) {
      d = { key, host, n, playing: false, track: null, bpm: null, volume: undefined, position: null, positionAt: 0, audibleSeq: 0,
            infoSeen: false };    // has a TrackInfo (or Loaded 0) told us what's on this deck?
      this.decks.set(key, d);
    }
    return d;
  }

  audible(d) {
    return d.playing && !!d.track && !NEVER_ON_AIR.has(d.track.type) &&
      (d.volume === undefined || d.volume > this.faderThreshold);
  }

  sig(d) {
    return d.track ? `${d.key}|${d.track.title}|${d.track.artist}` : null;
  }

  /** Does this deck still hold the track the overlay shows as now playing? */
  showing(d) {
    return this.sig(d) === this.sentSig;
  }

  handle(host, address, args) {
    const a = address.toLowerCase();
    if (a === "/syndicate/header/clock") {
      const beat = num(args[0]);
      if (beat >= 1 && beat <= 4) this.emit({ type: "beat", bpm: this.masterBpm || this.currentBpm() || 0, beatInBar: Math.round(beat) });
      return;
    }
    if (a === "/syndicate/header/bpm") {
      const bpm = num(args[0]);
      if (bpm > 0) { this.masterBpm = round2(bpm); this.sendTempo(this.masterBpm); }
      return;
    }
    let m = /^\/syndicate\/mixer\/ch(\d+)\/volume$/.exec(a);
    if (m) {
      const v = num(args[0]);
      if (v !== null) { this.deck(host, +m[1]).volume = v; this.decksChanged(this.update()); }   // urgent if it switched decks
      return;
    }
    m = /^\/syndicate\/deck\/(\d+)\/([a-z]+)$/.exec(a);
    if (!m) return;
    const d = this.deck(host, +m[1]);
    switch (m[2]) {
      case "playing":
        if (d.position !== null) { d.position = this.elapsed(d); d.positionAt = this.now(); }   // bank time played so far
        d.playing = truthy(args[0]);
        if (d.playing) this.checkInfo(d);
        break;
      case "loaded":
        d.loaded = truthy(args[0]);
        if (!d.loaded) { d.track = null; d.position = null; d.infoSeen = true; }
        else this.checkInfo(d);
        break;
      case "trackinfo": {
        const prev = d.track;
        d.track = parseTrackInfo(args);
        d.infoSeen = true;
        const r = this.repairs.get(host);
        if (r) r.asks = 0;
        if (!d.track || !prev || prev.title !== d.track.title || prev.artist !== d.track.artist) d.position = null;
        break;
      }
      case "bpm": {
        const bpm = num(args[0]);
        d.bpm = bpm > 0 ? round2(bpm) : null;
        if (d.key === this.current && !this.masterBpm && d.bpm) this.sendTempo(d.bpm);
        if (d.bpm) this.checkInfo(d);
        this.decksChanged(false);
        return;
      }
      case "position": {
        const p = num(args[0]);
        if (p === null) return;
        d.position = p; d.positionAt = this.now();
        this.checkInfo(d);
        if (this.showing(d) && this.now() - this.lastProgressAt >= 1000) this.sendProgress(d);
        this.decksChanged(false);
        return;
      }
      default:
        return;
    }
    this.update();
    this.decksChanged(true);
  }

  // A deck that plays, has a BPM or position, or says it's loaded, but never sent TrackInfo, lost that message:
  // UDP can drop packets, especially in the burst of a resend, and Syndicate only sends TrackInfo again when the
  // track changes. Give the burst repairDelayMs to finish, then ask that machine to send its state again. Asks at
  // most maxRepairs times until a TrackInfo arrives, so a switched-off subscription doesn't cause endless resends.
  checkInfo(d) {
    if (!this.requestResend || d.infoSeen) return;
    d.missingSince ??= this.now();
    this.armRepair(d.host, this.repairDelayMs);
  }

  armRepair(host, wait) {
    let r = this.repairs.get(host);
    if (!r) this.repairs.set(host, (r = { timer: null, asks: 0 }));
    if (r.timer || r.asks >= this.maxRepairs) return;
    r.timer = this.schedule(() => {
      r.timer = null;
      const now = this.now();
      const running = (x) => x.playing || !!x.bpm || x.position !== null || x.loaded === true;
      const missing = [...this.decks.values()].filter((x) => x.host === host && !x.infoSeen && x.missingSince != null && running(x));
      if (!missing.length) return;
      const due = missing.filter((x) => now - x.missingSince >= this.repairDelayMs);
      if (!due.length) {                                   // only decks that went quiet more recently: wait for them
        this.armRepair(host, Math.min(...missing.map((x) => x.missingSince + this.repairDelayMs - now)));
        return;
      }
      for (const x of due) x.missingSince = now;          // the next request for them waits a full delay again
      r.asks++;
      this.log(`deck ${due.map((x) => x.n).join(", ")} on ${host} is running but its TrackInfo never arrived: asking for a resend (${r.asks}/${this.maxRepairs})`);
      if (r.asks === this.maxRepairs) this.log(`if the track still doesn't show up, check that the TrackInfo subscription is on in Syndicate`);
      this.requestResend(host);
    }, wait);
  }

  /** Picks the now-playing deck and tells the overlay about changes. Returns true if it sent a nowPlaying. */
  update() {
    let best = null;
    for (const d of this.decks.values()) {
      if (this.audible(d)) { if (!d.audibleSeq) d.audibleSeq = ++this.seq; }
      else d.audibleSeq = 0;
      if (d.audibleSeq && (!best || d.audibleSeq > best.audibleSeq)) best = d;
    }
    if (best) {
      const sig = this.sig(best);
      if (sig !== this.sentSig) {
        const switched = best.key !== this.current;
        this.current = best.key; this.sentSig = sig;
        this.sendNowPlaying(best);
        if (switched && !this.masterBpm && (best.bpm || best.track.bpm)) this.sendTempo(best.bpm || best.track.bpm);
        return true;
      }
    }
    // keep showing the last track when nothing is audible; tell the overlay only when it stops / starts again
    // (update() runs on every fader move, so anything more would flood it). Only while the deck still holds that
    // track: once something else is loaded there (another track, a clip), its progress would not match the title.
    const cur = this.current && this.decks.get(this.current);
    if (cur && this.showing(cur) && cur.playing !== this.sentPlaying) this.sendProgress(cur);
    return false;
  }

  /** Every deck's state, for multi-deck overlays. */
  deckList() {
    return [...this.decks.values()]
      .sort((a, b) => (a.host === b.host ? a.n - b.n : a.host < b.host ? -1 : 1))
      .map((d) => {
        const t = d.track, elapsed = this.elapsed(d);
        return {
          host: d.host, deck: d.n, type: t?.type || null, loaded: !!t,
          title: t?.title ?? null, artist: t?.artist || null, key: t?.key || null,
          bpm: d.bpm || t?.bpm || null, duration: t?.length || 0, elapsed: elapsed === null ? null : round2(elapsed),
          playing: d.playing, volume: d.volume ?? null, nowPlaying: this.showing(d),
        };
      });
  }

  // urgent (load, play / stop, now playing switched): send at once. Otherwise (fader, BPM, position) send at most
  // once per decksIntervalMs, always following up with the latest state so a fader that stops moving ends up right.
  decksChanged(urgent) {
    const wait = this.decksIntervalMs - (this.now() - this.lastDecksAt);
    if (urgent || wait <= 0) return this.sendDecks();
    if (!this.decksTimer) this.decksTimer = this.schedule(() => { this.decksTimer = null; this.sendDecks(); }, wait);
  }

  sendDecks() {
    if (this.decksTimer) { this.cancel(this.decksTimer); this.decksTimer = null; }
    this.lastDecksAt = this.now();
    this.emit({ type: "decks", decks: this.deckList() });
  }

  currentBpm() {
    const d = this.current && this.decks.get(this.current);
    return d ? d.bpm || d.track?.bpm || 0 : 0;
  }

  elapsed(d) {
    if (d.position === null) return null;
    return d.position + (d.playing ? (this.now() - d.positionAt) / 1000 : 0);
  }

  sendNowPlaying(d) {
    const t = d.track;
    const elapsed = this.elapsed(d);
    this.log(`NOW PLAYING ${d.host} deck ${d.n}: ${t.artist} - ${t.title} (${d.bpm || t.bpm || "?"} BPM, ${t.key || "?"})`);
    this.lastProgressAt = this.now();
    this.sentPlaying = d.playing;
    this.emit({
      type: "nowPlaying", source: "SYNDICATE", host: d.host, deck: d.n,
      title: t.title, artist: t.artist || null, key: t.key || null,
      bpm: d.bpm || t.bpm || null, duration: t.length || 0, elapsed: elapsed ?? 0, playing: d.playing,
    });
  }

  progressMessage(d) {
    const elapsed = this.elapsed(d);
    return { type: "progress", deck: d.n, playing: d.playing, duration: d.track?.length || 0, ...(elapsed !== null && { elapsed }) };
  }

  sendProgress(d) {
    this.lastProgressAt = this.now();
    this.sentPlaying = d.playing;
    this.emit(this.progressMessage(d));
  }

  /** Progress of the deck now playing right now, for an overlay that just connected; null if there is none. */
  currentProgress() {
    const d = this.current && this.decks.get(this.current);
    return d && this.showing(d) ? this.progressMessage(d) : null;
  }

  sendTempo(bpm) {
    if (!(bpm > 0) || Math.abs(bpm - this.lastTempo) < 0.05) return;
    this.lastTempo = bpm;
    this.emit({ type: "tempo", bpm });
  }
}
