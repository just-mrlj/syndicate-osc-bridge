# Syndicate OSC Bridge

A small Node service that turns the OSC feedback of [Syndicate](https://untitledaudiosyndicate.com/syndicate), the live performance software for DJs, into live data for stream overlays:

- It listens for **Syndicate's OSC feedback** over UDP. From it, it works out which deck is actually on air, the track on that deck, the tempo and the master beat clock.
- It pushes the result to every connected overlay over **WebSocket**, either for the one on-air deck or for all four decks.
- It relays any JSON you `POST` to it, so Streamer.bot, scripts or `curl` can drive the overlay too.

The only dependency is [`ws`](https://github.com/websockets/ws). OSC is decoded in plain Node. Two example overlays are included:

<p>
  <img src="docs/single.png" alt="Single-deck example: a card showing the on-air track, its progress and the beat" width="49%">
  <img src="docs/multi.png" alt="Multi-deck example: four deck cards with track, play state, progress and channel fader" width="49%">
</p>

```
Syndicate ──OSC/UDP :9096──▶  bridge  ──WebSocket :8787──▶  overlay (browser, OBS, OGraf renderer, …)
          ◀─Resend :9090───          ◀──POST /event──────  Streamer.bot, curl, …
```

This is an **unofficial** community project. It is **not** made, endorsed or supported by Syndicate's developers.

---

## Setup

Needs Node.js 18 or newer.

```bash
npm install
npm start
```

```
[syndicate] listening for OSC feedback on udp://0.0.0.0:9096
[bridge] overlays: ws://127.0.0.1:8787   events: POST http://127.0.0.1:8787/event   health: GET /health
[bridge] examples: http://127.0.0.1:8787/examples/single.html   http://127.0.0.1:8787/examples/multi.html
```

### 1. Point Syndicate at the bridge

1. **Settings → OSC:** turn **OSC INPUT ENABLED** on and leave the **LISTEN PORT** at **9090**. With OSC input off, Syndicate sends no feedback at all. The bridge sends one message to that port, `/Syndicate/Feedback/Resend 1`, which asks Syndicate to send its current state, so decks loaded before the bridge started still show up.
2. **Settings → OSC FEEDBACK:** set **DEST IP** to the IP of the computer running the bridge (`127.0.0.1` if it's the same computer) and **PORT** to **9096**.
3. **Settings → OSC FEEDBACK → SUBSCRIPTIONS:** turn on

   | Subscription | Needed for |
   |---|---|
   | Deck **TrackInfo**, **Playing**, **Loaded** | required: what's loaded and running |
   | Mixer channel **Volume** | strongly recommended: tells cueing apart from playing out (see [How now playing is chosen](#how-now-playing-is-chosen)) |
   | Deck **Position** | progress bar |
   | Deck **BPM** | tempo when there is no master tempo |
   | Header **Clock** and **BPM** | beat sync and master tempo |

4. Keep the **ADDRESS ROOT** (Mapping → OSC API) at its default, `/Syndicate/`. The bridge doesn't understand other roots.

Only one program can listen on UDP 9096 at a time. If another feedback listener (a test script, a second bridge) holds the port, the bridge prints `port 9096 is taken`, keeps serving overlays, reports the problem in `/health` and tries the port again every 10 seconds. It starts listening by itself once the port is free. To use another port instead, set `OSC_PORT` and change the feedback port in Syndicate to match.

### 2. Connect an overlay

An overlay is any web page or graphic that opens a WebSocket to the bridge: a browser tab, an OBS browser source, [OGraf](https://ograf.ebu.io/), or a renderer such as [SuperFly Engine](https://superfly.tv/). The overlay connects to the bridge, not the other way round, so give it the bridge's address **as seen from the machine that renders the overlay**:

| Where the bridge runs | Overlay address | Start the bridge with |
|---|---|---|
| Same machine as the browser / renderer | `ws://127.0.0.1:8787` | `npm start` |
| Another machine on the LAN | `ws://<bridge-ip>:8787` | `HOST=0.0.0.0 npm start` (see [Security](#security)) |

Each overlay also picks a **mode** by adding it to that address:

| Mode | Address | Gets |
|---|---|---|
| single deck (default) | `ws://127.0.0.1:8787` | the one on-air deck: `nowPlaying`, `progress`, plus `tempo` and `beat` |
| multi deck | `ws://127.0.0.1:8787/?mode=multi` | all of the above, plus a `decks` snapshot of every deck |

One bridge serves both at once, for example a now-playing lower third and a four-deck status view. An unknown mode falls back to single and is logged. The data each mode gets is described in [Messages sent to overlays](#messages-sent-to-overlays).

#### The example overlays

The bridge serves two minimal example overlays, one per mode, shown in the screenshots above:

- `http://<bridge>:8787/examples/single.html`: a centered now-playing card
- `http://<bridge>:8787/examples/multi.html`: decks 1–4 in a 2 × 2 grid

Served that way, they connect back to the bridge they came from, so they work as-is in a browser or as an OBS browser source. Opened from disk, they use `ws://127.0.0.1:8787`. URL options:

| Option | Page | |
|---|---|---|
| `?ws=ws://192.168.1.20:8787` | both | connect to another bridge |
| `?transparent` | both | no page background, for OBS |
| `?host=192.168.1.50` | multi | which Syndicate machine to show (default: the first one heard) |
| `?columns=1` … `?columns=4` | multi | grid layout: 1 = a column of four, 4 = one row (default: `--columns` in the page's CSS, 2) |

Colours and sizes are CSS variables at the top of each page. They are meant as starting points for your own overlays.

#### Things that block the connection

- **Firewall:** on the bridge machine, allow inbound TCP 8787 for the overlays and UDP 9096 for Syndicate.
- **HTTPS pages:** a page served over `https://` cannot open plain `ws://` to another machine; browsers block it as mixed content. `ws://127.0.0.1` is still allowed. So either run the bridge on the rendering machine, or serve the overlay over plain http on the LAN.

### 3. Check it

Open `http://<bridge>:8787/health`. It answers `200` when everything is up, and `503` with `"ok": false` while the OSC port isn't bound, so an uptime monitor can watch the status code.

```jsonc
{
  "ok": true,
  "clients": 1,                                   // overlays connected right now
  "modes": { "single": 1, "multi": 0 },           // ... and which mode they asked for
  "nowPlaying": { "title": "…", "deck": 1, … },   // last nowPlaying sent
  "syndicate": {
    "enabled": true,
    "osc": { "address": "0.0.0.0:9096", "state": "listening", "since": "2026-12-17T02:44:56.204Z" },
    "hosts": { "192.168.1.50": { "packets": 812, "lastSeenMsAgo": 40 } },
    "decks": [ { "host": "192.168.1.50", "deck": 1, "type": "track", "playing": true, "volume": 1,
                 "bpm": 128, "track": "Artist - Title", "nowPlaying": true } ]
  }
}
```

| What `/health` shows | Meaning |
|---|---|
| `osc.state: "error"` (HTTP 503) | The bridge can't bind the OSC port. `osc.code` says why: `EADDRINUSE` means another program holds it. `since` is when it started failing; it retries every `retryInS` seconds. |
| `clients: 0` | No overlay is connected. Check the overlay's bridge address, `HOST`, and the firewall on TCP 8787. |
| `hosts: {}` | No OSC is arriving. Check OSC INPUT ENABLED, Syndicate's feedback destination and the firewall on UDP 9096. |
| Hosts present, but no `decks` | Feedback arrives but isn't understood: check that the address root is `/Syndicate/`. |
| Hosts present, decks with `track: null` | The TrackInfo subscription is off. |
| `volume: null` on every deck | Volume feedback is off, so a deck you are only cueing can take over the overlay. |

---

## How it works

### Files

| File | |
|---|---|
| `bridge.mjs` | Entry point: HTTP + WebSocket server, UDP socket, Resend requests, `/health`, the two example pages |
| `syndicate.mjs` | `SyndicateState`: turns OSC messages into deck state, picks now playing, emits overlay messages |
| `osc.mjs` | OSC 1.0 decoder (messages, nested bundles, all common type tags) and a small encoder |
| `examples/single.html`, `examples/multi.html` | example overlays for single- and multi-deck mode |
| `docs/` | the screenshots in this README |
| `test/syndicate.test.mjs` | `npm test`: decoder checks against packets built by python-osc, plus the deck-selection rules |
| `test/bridge.test.mjs` | `npm test`: runs the real bridge on free ports: single and multi-deck overlays, the example pages, malformed WebSocket clients, a taken OSC or HTTP port, a bad `FADER_THRESHOLD` |

### Endpoints

Everything runs on one port, `PORT` (default 8787):

| Endpoint | |
|---|---|
| WebSocket, any path | overlays connect here; add `?mode=multi` for multi-deck mode |
| `GET /health` | status as JSON, see [Check it](#3-check-it) |
| `POST /event` | relays JSON to every overlay, see [below](#post-event-relay-anything) |
| `GET /examples/single.html`, `GET /examples/multi.html` | the example overlays |

Anything else answers `404`. Every response allows cross-origin requests (`Access-Control-Allow-Origin: *`).

### OSC addresses read

Addresses are matched case-insensitively, as Syndicate does. The full list of what Syndicate can send is in its user guide, chapter 14 ([OSC control](https://untitledaudiosyndicate.com/docs?c=c14)).

| Address | Arguments | Used for |
|---|---|---|
| `/Syndicate/Deck/<n>/TrackInfo` | title, artist, key, bpm, length (s), bars, beats, type | the deck's track (`type` `empty` = unloaded) |
| `/Syndicate/Deck/<n>/Playing` | 0 / 1 | running or not |
| `/Syndicate/Deck/<n>/Loaded` | 0 / 1 | 0 clears the deck |
| `/Syndicate/Deck/<n>/Position` | seconds | progress |
| `/Syndicate/Deck/<n>/BPM` | float | deck tempo |
| `/Syndicate/Mixer/CH<n>/Volume` | 0–1 | channel fader of deck *n* |
| `/Syndicate/Header/Clock` | beat in bar, 1–4 | one `beat` per tick |
| `/Syndicate/Header/BPM` | float | master tempo |

Anything else is ignored. Packets that can't be parsed are logged and dropped.

**Multiple machines:** decks are keyed by the sender's IP, so deck 1 on two machines stays separate. The first time a new IP sends feedback, the bridge asks that machine to resend its state. Machines listed at start-up are asked straight away.

**Lost messages:** OSC travels over UDP, which can drop packets, most likely during the burst of a resend. Syndicate sends a track's TrackInfo again only when the track changes, so a lost TrackInfo would leave a deck without its title until the next track. The bridge notices when a deck plays, reports a BPM or position, or says it's loaded, but has sent no TrackInfo for 2 seconds. It then asks that machine for another resend, up to 3 times until a TrackInfo arrives, and logs it:

```
[syndicate] deck 2 on 192.168.1.50 is running but its TrackInfo never arrived: asking for a resend (1/3)
```

If the third request doesn't help, it also logs a hint to check the TrackInfo subscription, and stops asking.

### How now playing is chosen

Syndicate's feedback doesn't say which deck the audience hears, so the bridge works it out. A deck is **audible** when all three are true:

1. it is playing,
2. it has something loaded that isn't a MIDI clip (`type` `clip`: a clip deck sends MIDI and makes no sound of its own),
3. its channel fader is above `FADER_THRESHOLD` (default `0.02`), or Syndicate sends no Volume for it.

**Now playing is the deck that most recently became audible.** In a normal mix:

| You do | Overlay shows |
|---|---|
| Play deck 1, fader up | deck 1 |
| Cue deck 2 in headphones, fader down | still deck 1 |
| Bring deck 2's fader up | deck 2 |
| Fade deck 1 out and stop it | still deck 2 |
| Stop everything | deck 2's track stays; the progress bar pauses |
| Load a new track on the live deck | the new track |
| Load a new track on the live deck while it's stopped | the old track, without progress, until the new one plays |
| Play a MIDI clip deck, fader up | no change |

Without Volume feedback, rule 3 is always true. The overlay then switches as soon as you press play on the next deck, even if you are only cueing it.

Syndicate's Volume runs evenly over the fader's −60 to 0 dB travel, so `0.5` is −30 dB and the default threshold of `0.02` is about −59 dB, which is a fader that's practically all the way down.

### Messages sent to overlays

All messages are JSON over the WebSocket. Single- and multi-deck overlays get the same messages, except `decks`, which only multi-deck overlays get.

```jsonc
// the on-air deck or its track changed
{ "type": "nowPlaying", "source": "SYNDICATE", "host": "192.168.1.50", "deck": 2,
  "title": "…", "artist": "…", "key": "8A", "bpm": 128, "duration": 368.0,
  "elapsed": 12.4, "playing": true }

// the on-air deck paused or resumed, plus at most once a second from Position
{ "type": "progress", "deck": 2, "playing": false, "duration": 368.0, "elapsed": 95.2 }

// master tempo (Header BPM), or the on-air deck's BPM if there is no master; only on a change of 0.05 or more
{ "type": "tempo", "bpm": 128 }

// every Header Clock tick
{ "type": "beat", "bpm": 128, "beatInBar": 3 }

// multi-deck overlays only: every deck the bridge has heard of, sorted by host and deck
{ "type": "decks", "decks": [
  { "host": "192.168.1.50", "deck": 1, "type": "track", "loaded": true,
    "title": "…", "artist": "…", "key": "8A", "bpm": 128, "duration": 368.0,
    "elapsed": 95.2, "playing": true, "volume": 0.8, "nowPlaying": true },
  { "host": "192.168.1.50", "deck": 2, "type": null, "loaded": false,
    "title": null, "artist": null, "key": null, "bpm": null, "duration": 0,
    "elapsed": null, "playing": false, "volume": 0, "nowPlaying": false }
] }
```

- **Missing values:** in `nowPlaying`, `artist`, `key` and `bpm` are `null` when Syndicate doesn't report them, and `elapsed` is `0` until a position is known. `progress` leaves `elapsed` out until a position is known.
- **Time between updates:** the bridge works out `elapsed` from the clock between position updates, so pausing keeps the time played up to the pause.

About `decks`:

- **When it's sent:** at once when a deck loads, unloads, starts or stops, or when the on-air deck changes. Fader, BPM and position changes send it at most every 250 ms, and the latest values always follow.
- **`nowPlaying`** marks the deck a single-deck overlay shows. It stays on after that deck stops, for as long as the deck still holds that track.
- **`type`** is `track`, `clip`, `sampler` or `arrangement`, as Syndicate reports it; `null` when nothing is loaded.
- **`elapsed`** is `null` until Syndicate has sent a position for that deck. Syndicate only sends Position when it changes, so a deck that hasn't moved since the bridge started may stay `null`.
- **`volume`** is the channel fader, 0–1, or `null` without Volume feedback.

**When an overlay connects,** it immediately gets the last `nowPlaying` followed by a `progress` with the current time, the last `tempo`, and in multi-deck mode the last `decks`. A reloaded overlay doesn't sit empty until something changes.

**Tips for writing an overlay:**

- **Run your own clock.** Count `elapsed` up yourself while `playing` is true, instead of waiting for the next message. Run a beat clock from `tempo` and use `beat` only to snap it into phase. Late or lost UDP packets then don't stall the visuals.
- **Insert text as text.** Put titles and anything relayed through `POST /event` into the page with `textContent`, never `innerHTML`.

### `POST /event`: relay anything

Every JSON message you post goes to all connected overlays unchanged. You can send one message or an array; each needs a `type`. Apart from that, the bridge doesn't care what's in them: custom types such as `alert` are a contract between whatever posts them and your overlay.

```bash
curl -X POST localhost:8787/event -H 'Content-Type: application/json' \
  -d '{"type":"alert","kind":"raid","user":"someone","amount":25}'

curl -X POST localhost:8787/event -H 'Content-Type: application/json' \
  -d '[{"type":"nowPlaying","title":"Track","artist":"Artist","bpm":140,"key":"Fm"},{"type":"emoji","emoji":"🔥","count":50}]'
```

Responses: `204` for OK, `400` for bad JSON or a message without `type`, `413` for a body over 2 MB. A `nowPlaying` posted here stays until Syndicate reports the next change.

`npm run relay` starts only this relay, without the UDP listener.

---

## Configuration

| Environment | Flag | Default | |
|---|---|---|---|
| `PORT` | | `8787` | HTTP + WebSocket port |
| `HOST` | | `127.0.0.1` | interface for HTTP + WebSocket (`0.0.0.0` = all) |
| `OSC_PORT` | `--osc-port <n>` | `9096` | UDP port for Syndicate feedback |
| `OSC_HOST` | | `0.0.0.0` | interface for feedback |
| `SYNDICATE_PORT` | `--syndicate-port <n>` | `9090` | Syndicate's OSC listen port (Resend requests) |
| `SYNDICATE_HOSTS` | plain arguments | none | Syndicate machines to ask for a resend at start-up, comma-separated |
| `OSC_RETRY_S` | | `10` | seconds between attempts to bind the OSC port while it is taken |
| `FADER_THRESHOLD` | | `0.02` | Volume above this counts as fader up. Anything that isn't a number from 0 to below 1 logs a warning and uses `0.02` |
| | `--no-syndicate` | | relay only |

```bash
npm start -- 192.168.1.50 192.168.1.51        # ask both machines to resend at start-up
HOST=0.0.0.0 FADER_THRESHOLD=0.1 npm start    # overlays elsewhere on the LAN, ignore faders below 10 %
```

### Running it unattended

Any process manager works. For example, a systemd user service:

```ini
# ~/.config/systemd/user/syndicate-osc-bridge.service
[Unit]
Description=Syndicate OSC Bridge

[Service]
WorkingDirectory=%h/syndicate-osc-bridge
Environment=HOST=0.0.0.0
ExecStart=/usr/bin/node bridge.mjs
Restart=on-failure

[Install]
WantedBy=default.target
```

```bash
systemctl --user enable --now syndicate-osc-bridge
journalctl --user -u syndicate-osc-bridge -f
```

Adjust `ExecStart` if `which node` shows another path, for example with nvm.

The bridge is stateless. A restart asks the known Syndicate machines to resend their state, and overlays reconnect by themselves. If the HTTP port is taken, the bridge exits with code 1, so the service manager can retry. If the OSC port is taken, it keeps running and retries by itself (see [above](#1-point-syndicate-at-the-bridge)).

---

## Security

The bridge is built for a trusted local network:

- **No authentication.** Anyone who can reach the HTTP port can connect as an overlay, which means reading the deck data, and can `POST /event`, which puts anything on your overlays.
- **The default, `HOST=127.0.0.1`,** only accepts connections from the same machine. `HOST=0.0.0.0` opens it to the whole network: only do that on a LAN you trust, and firewall the port from everything else.
- **Cross-origin requests are allowed,** so a web page open in a browser that can reach the bridge can also post events and read the data. Running the bridge on a dedicated streaming machine, where nobody browses the web, avoids this.
- **The OSC port accepts packets from anyone who can reach it.** A device that sends fake Syndicate feedback could change what the overlays show, and the bridge sends one Resend request to each new sender.

What the bridge does guard against:

- **POST bodies** are limited to 2 MB.
- **Malformed WebSocket clients** are disconnected without affecting the rest.
- **Files:** only the two example pages are served from disk.
- **The example pages** insert all text as text, never as HTML.

---

## Limitations

- **Address root:** only Syndicate's default `/Syndicate/` is understood. With a custom root, feedback is counted in `/health` but otherwise ignored.
- **One feedback destination:** Syndicate sends feedback to a single IP and port, so while the bridge receives it, no other app (a control surface, lighting software) can.
- **No master deck:** Syndicate's feedback doesn't say which deck is the tempo MASTER, so the bridge can't show "the master deck". It picks the on-air deck by its own rules ([above](#how-now-playing-is-chosen)).
- **Mixer:** deck *n* is assumed to play through mixer channel *n*, as in Syndicate's docs. Mute, solo and the channel's output routing are not taken into account.
- **Deck types:** MIDI clip decks never go on air; sampler and arrangement decks can.
- **IPv4 only** for OSC, as Syndicate's feedback destination is an IPv4 address too.

---

## Development

```bash
npm ci          # exact dependencies from package-lock.json
npm test        # node --test test/
```

The decoder tests use packets generated by python-osc, an independent OSC implementation, stored as hex. The `SyndicateState` tests drive it with a fake clock, and cover fader logic, MIDI clip decks, the `decks` snapshots and their rate limit, multiple machines, unloading, pause/resume timing, the master clock and tempo. The bridge tests start `bridge.mjs` as a child process on free ports.

To try it without Syndicate, send it OSC from anything. With python-osc:

```python
from pythonosc.udp_client import SimpleUDPClient
c = SimpleUDPClient("127.0.0.1", 9096)
c.send_message("/Syndicate/Deck/1/TrackInfo", ["Title", "Artist", "8A", 128.0, 360.0, 192, 768, "track"])
c.send_message("/Syndicate/Deck/1/Playing", 1)
c.send_message("/Syndicate/Header/Clock", 1)
```

---

## Credits

- **OSC reference:** Syndicate's user guide, chapter 14, [OSC control](https://untitledaudiosyndicate.com/docs?c=c14).
- **Thanks** to [DeckBridge](https://github.com/ericdahl-dev/deckbridge) and [lemuricate-syndicate](https://github.com/jacebot/lemuricate-syndicate), whose early work with Syndicate's feedback addresses helped get this started.

---

## License

[MIT](LICENSE) © 2026 Leon Kottke (mr-lj)
