// Minimal OSC 1.0 codec (UDP packets): messages and nested bundles.
// Decodes the argument types Syndicate and common OSC senders use; throws on malformed packets.

const BUNDLE = "#bundle";
const pad4 = (n) => (n + 3) & ~3;

function readString(buf, off) {
  const end = buf.indexOf(0, off);
  if (end < 0) throw new Error("unterminated OSC string");
  return [buf.toString("utf8", off, end), pad4(end + 1)];
}

function need(buf, off, n) {
  if (off + n > buf.length) throw new Error("truncated OSC argument");
}

/** Decode one UDP payload into a flat list of { address, args }. Bundles are unpacked in order. */
export function decodePacket(buf, out = []) {
  if (buf.length >= 16 && buf.toString("ascii", 0, 7) === BUNDLE && buf[7] === 0) {
    let off = 16;                                            // "#bundle\0" + 8-byte timetag
    while (off + 4 <= buf.length) {
      const size = buf.readInt32BE(off); off += 4;
      if (size < 0 || off + size > buf.length) throw new Error("bad OSC bundle element size");
      decodePacket(buf.subarray(off, off + size), out);
      off += size;
    }
    return out;
  }
  let [address, off] = readString(buf, 0);
  if (address[0] !== "/") throw new Error(`not an OSC address: ${JSON.stringify(address.slice(0, 40))}`);
  const args = [];
  if (off < buf.length) {
    let tags;
    [tags, off] = readString(buf, off);
    if (tags[0] === ",") {
      for (const t of tags.slice(1)) {
        switch (t) {
          case "i": need(buf, off, 4); args.push(buf.readInt32BE(off)); off += 4; break;
          case "f": need(buf, off, 4); args.push(buf.readFloatBE(off)); off += 4; break;
          case "d": need(buf, off, 8); args.push(buf.readDoubleBE(off)); off += 8; break;
          case "h": need(buf, off, 8); args.push(Number(buf.readBigInt64BE(off))); off += 8; break;
          case "t": need(buf, off, 8); args.push(buf.readBigUInt64BE(off)); off += 8; break;
          case "r": case "m": need(buf, off, 4); args.push(buf.readUInt32BE(off)); off += 4; break;
          case "c": need(buf, off, 4); args.push(String.fromCodePoint(buf.readUInt32BE(off))); off += 4; break;
          case "s": case "S": { let s; [s, off] = readString(buf, off); args.push(s); break; }
          case "b": {
            need(buf, off, 4);
            const n = buf.readInt32BE(off); off += 4;
            need(buf, off, n);
            args.push(buf.subarray(off, off + n)); off = pad4(off + n);
            break;
          }
          case "T": args.push(true); break;
          case "F": args.push(false); break;
          case "N": args.push(null); break;
          case "I": args.push(Infinity); break;
          case "[": case "]": break;                        // array markers: flattened
          default: throw new Error(`unsupported OSC type tag "${t}"`);
        }
      }
    }
  }
  out.push({ address, args });
  return out;
}

/** Encode a message. Numbers that are integers become "i", others "f"; strings "s"; booleans T/F. */
export function encodeMessage(address, args = []) {
  const str = (s) => { const b = Buffer.from(s + "\0", "utf8"); return Buffer.concat([b, Buffer.alloc(pad4(b.length) - b.length)]); };
  let tags = ",";
  const parts = [];
  for (const a of args) {
    if (typeof a === "boolean") tags += a ? "T" : "F";
    else if (typeof a === "number" && Number.isInteger(a) && a >= -2147483648 && a <= 2147483647) {
      tags += "i"; const b = Buffer.alloc(4); b.writeInt32BE(a); parts.push(b);
    } else if (typeof a === "number") { tags += "f"; const b = Buffer.alloc(4); b.writeFloatBE(a); parts.push(b); }
    else if (typeof a === "string") { tags += "s"; parts.push(str(a)); }
    else throw new Error(`cannot encode OSC argument ${typeof a}`);
  }
  return Buffer.concat([str(address), str(tags), ...parts]);
}
