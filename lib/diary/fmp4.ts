// Just enough of the ISO base media file format (ISO/IEC 14496-12, codec
// boxes from -15) for the stream player (components/diary/stream.ts): the
// codec string a fragmented MP4 recording needs for Media Source Extensions,
// and where in a part of it the first whole fragment starts and at what time.
// Pure: no DOM, no fetch. A box is a 32-bit big-endian size (1: a 64-bit size
// follows the type; 0: to the end), a 4-letter type, then its body.

type Box = { type: string; start: number; body: number; end: number };

/** The boxes laid end to end in `b[from, to)`; one running past `to` ends the walk. */
function boxes(b: Uint8Array, from: number, to: number): Box[] {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const out: Box[] = [];
  let at = from;
  while (at + 8 <= to) {
    let size = v.getUint32(at);
    let body = at + 8;
    if (size === 1) {
      if (at + 16 > to) break;
      size = v.getUint32(at + 8) * 2 ** 32 + v.getUint32(at + 12);
      body = at + 16;
    } else if (size === 0) size = to - at;
    if (size < body - at || at + size > to) break;
    out.push({ type: fourcc(b, at + 4), start: at, body, end: at + size });
    at += size;
  }
  return out;
}

const fourcc = (b: Uint8Array, at: number) =>
  String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);

function child(b: Uint8Array, parent: Box | undefined, type: string): Box | undefined {
  return parent && boxes(b, parent.body, parent.end).find((x) => x.type === type);
}

const hex = (n: number) => n.toString(16).toUpperCase();

/** `avc1.PPCCLL` from avcC: profile, compatibility flags, level. */
function avcCodec(b: Uint8Array, avcC: Box | undefined): string | null {
  if (!avcC || avcC.end - avcC.body < 4) return null;
  const at = avcC.body + 1;
  return `avc1.${[b[at], b[at + 1], b[at + 2]].map((n) => hex(n).padStart(2, '0')).join('')}`;
}

/**
 * HEVC's string from hvcC (ISO/IEC 14496-15 Annex E): profile space and
 * profile, compatibility flags bit-reversed, tier and level, then the
 * constraint bytes without the trailing zero ones; `hvc1.1.6.L120.B0`.
 */
function hevcCodec(b: Uint8Array, entry: string, hvcC: Box | undefined): string | null {
  if (!hvcC || hvcC.end - hvcC.body < 13) return null;
  const at = hvcC.body + 1;
  const space = ['', 'A', 'B', 'C'][b[at] >> 6];
  const tier = b[at] & 0x20 ? 'H' : 'L';
  const profile = b[at] & 0x1f;
  let flags = 0;
  for (let i = 0; i < 32; i++) {
    const byte = b[at + 1 + (i >> 3)];
    if (byte & (0x80 >> (i & 7))) flags += 2 ** i;
  }
  const constraints = Array.from(b.subarray(at + 5, at + 11));
  while (constraints.length && constraints[constraints.length - 1] === 0)
    constraints.pop();
  return [
    entry,
    `${space}${profile}`,
    hex(flags),
    `${tier}${b[at + 11]}`,
    ...constraints.map(hex),
  ].join('.');
}

/** An MPEG-4 descriptor's tag, body start and end, from `at`. */
function descriptor(b: Uint8Array, at: number, end: number) {
  if (at + 2 > end) return null;
  const tag = b[at];
  let size = 0;
  let i = at + 1;
  for (let n = 0; n < 4; n++, i++) {
    if (i >= end) return null;
    size = size * 128 + (b[i] & 0x7f);
    if (!(b[i] & 0x80)) {
      i++;
      break;
    }
  }
  return i + size > end ? null : { tag, body: i, end: i + size };
}

/** `mp4a.<objectTypeIndication>.<audio object type>` from esds; null when it does not parse. */
function aacCodec(b: Uint8Array, esds: Box | undefined): string | null {
  if (!esds) return null;
  const es = descriptor(b, esds.body + 4, esds.end);
  if (!es || es.tag !== 0x03 || es.body + 3 > es.end) return null;
  const flags = b[es.body + 2];
  let at = es.body + 3;
  if (flags & 0x80) at += 2;
  if (flags & 0x40) at += 1 + (b[at] ?? 0);
  if (flags & 0x20) at += 2;
  const config = descriptor(b, at, es.end);
  if (!config || config.tag !== 0x04 || config.body + 13 > config.end) return null;
  const oti = b[config.body];
  const specific = descriptor(b, config.body + 13, config.end);
  if (oti !== 0x40 || !specific || specific.tag !== 0x05 || specific.body >= specific.end)
    return `mp4a.${hex(oti)}`;
  let aot = b[specific.body] >> 3;
  if (aot === 31) {
    if (specific.body + 1 >= specific.end) return null;
    aot = 32 + (((b[specific.body] & 0x07) << 3) | (b[specific.body + 1] >> 5));
  }
  return `mp4a.40.${aot}`;
}

/** Bytes of fields before a sample entry's child boxes (QuickTime sound versions 1 and 2 add more). */
function entryFields(b: Uint8Array, entry: Box, kind: 'vide' | 'soun'): number {
  if (kind === 'vide') return 78;
  const version = (b[entry.body + 8] << 8) | b[entry.body + 9];
  return version === 1 ? 44 : version === 2 ? 64 : 28;
}

/**
 * What a fragmented MP4's first part says about the file: the MIME type with
 * codecs for `MediaSource.isTypeSupported` and `addSourceBuffer`, and the
 * video track's id and timescale. Null unless the part starts with `ftyp`,
 * holds a complete `moov` with `mvex` (fragmented), and every track is video
 * or sound in a codec named here (H.264, HEVC, AAC, Opus), with one video.
 */
export function readInit(
  part0: Uint8Array
): { mime: string; video: number; timescale: number } | null {
  const top = boxes(part0, 0, part0.length);
  if (top[0]?.type !== 'ftyp') return null;
  const moov = top.find((x) => x.type === 'moov');
  if (!moov || !child(part0, moov, 'mvex')) return null;
  const v = new DataView(part0.buffer, part0.byteOffset, part0.byteLength);
  let video: { codec: string; id: number; timescale: number } | null = null;
  let audio: string | null = null;
  for (const trak of boxes(part0, moov.body, moov.end)) {
    if (trak.type !== 'trak') continue;
    const tkhd = child(part0, trak, 'tkhd');
    const mdia = child(part0, trak, 'mdia');
    const mdhd = child(part0, mdia, 'mdhd');
    const hdlr = child(part0, mdia, 'hdlr');
    const stsd = child(part0, child(part0, child(part0, mdia, 'minf'), 'stbl'), 'stsd');
    const long = (box: Box) => part0[box.body] === 1;
    const fits = (box: Box | undefined, v0: number, v1: number): box is Box =>
      !!box && box.end - box.body >= (long(box) ? v1 : v0);
    if (!fits(tkhd, 16, 24) || !fits(mdhd, 16, 24) || !fits(hdlr, 12, 12)) return null;
    if (!stsd || stsd.end - stsd.body < 16) return null;
    const id = v.getUint32(tkhd.body + (long(tkhd) ? 20 : 12));
    const timescale = v.getUint32(mdhd.body + (long(mdhd) ? 20 : 12));
    const kind = fourcc(part0, hdlr.body + 8);
    const entry = boxes(part0, stsd.body + 8, stsd.end)[0];
    if (!entry || (kind !== 'vide' && kind !== 'soun')) return null;
    const inner = boxes(part0, entry.body + entryFields(part0, entry, kind), entry.end);
    const config = (type: string) => inner.find((x) => x.type === type);
    if (kind === 'vide') {
      const codec =
        entry.type === 'avc1' || entry.type === 'avc3'
          ? avcCodec(part0, config('avcC'))
          : entry.type === 'hvc1' || entry.type === 'hev1'
            ? hevcCodec(part0, entry.type, config('hvcC'))
            : null;
      if (!codec || video) return null;
      video = { codec, id, timescale };
    } else {
      const codec =
        entry.type === 'mp4a'
          ? (aacCodec(part0, config('esds')) ?? 'mp4a.40.2')
          : entry.type === 'Opus'
            ? 'opus'
            : null;
      if (!codec || audio) return null;
      audio = codec;
    }
  }
  if (!video || video.timescale === 0) return null;
  const codecs = audio ? `${video.codec},${audio}` : video.codec;
  return {
    mime: `video/mp4; codecs="${codecs}"`,
    video: video.id,
    timescale: video.timescale,
  };
}

const MFHD = [0, 0, 0, 0x10, 0x6d, 0x66, 0x68, 0x64]; // size 16, 'mfhd'

/**
 * The offset of the first `moof` at or after `from`, else -1. Parts are cut
 * at any byte, so a part may start in the middle of a fragment; a match must
 * read as a real `moof` (size at least 24) whose first child is a 16-byte `mfhd`.
 */
export function fragmentStart(bytes: Uint8Array, from = 0): number {
  for (let i = Math.max(0, from); i + 16 <= bytes.length; i++) {
    if (
      bytes[i + 4] !== 0x6d ||
      bytes[i + 5] !== 0x6f ||
      bytes[i + 6] !== 0x6f ||
      bytes[i + 7] !== 0x66
    )
      continue;
    const size =
      ((bytes[i] << 24) | (bytes[i + 1] << 16) | (bytes[i + 2] << 8) | bytes[i + 3]) >>>
      0;
    if (size >= 24 && MFHD.every((x, j) => bytes[i + 8 + j] === x)) return i;
  }
  return -1;
}

/**
 * Seconds at which the fragment whose `moof` is at `at` starts, from the
 * `tfdt` (version 0 or 1) of the `traf` for track `video`, at `timescale`;
 * null when the bytes hold no such time.
 */
export function fragmentTime(
  bytes: Uint8Array,
  at: number,
  video: number,
  timescale: number
): number | null {
  const [moof] = boxes(bytes, at, bytes.length);
  if (moof?.type !== 'moof') return null;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (const traf of boxes(bytes, moof.body, moof.end)) {
    if (traf.type !== 'traf') continue;
    const tfhd = child(bytes, traf, 'tfhd');
    if (!tfhd || tfhd.end - tfhd.body < 8 || v.getUint32(tfhd.body + 4) !== video)
      continue;
    const tfdt = child(bytes, traf, 'tfdt');
    if (!tfdt || tfdt.end - tfdt.body < (bytes[tfdt.body] === 1 ? 12 : 8)) return null;
    const time =
      bytes[tfdt.body] === 1
        ? v.getUint32(tfdt.body + 4) * 2 ** 32 + v.getUint32(tfdt.body + 8)
        : v.getUint32(tfdt.body + 4);
    return time / timescale;
  }
  return null;
}
