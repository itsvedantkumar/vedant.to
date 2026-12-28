// Synthetic audio files for the diary's tests, built byte by byte in pure Node:
// no recording, no voice, no encoder. Each answers a small file of one kind,
// valid enough for lib/diary/audio.ts to sniff (or refuse) it. The ones a
// browser can play are said so; the e2e test (tests/e2e/diary.test.ts) muxes
// real Opus packets from Chrome with muxOggOpus.

type Bytes = Uint8Array<ArrayBuffer>;

function concat(parts: readonly Uint8Array[]): Bytes {
  let length = 0;
  for (const p of parts) length += p.length;
  const out = new Uint8Array(length);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const ascii = (s: string): Bytes => Uint8Array.from(s, (c) => c.charCodeAt(0));

function u16le(n: number): Bytes {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, n, true);
  return b;
}

function u32le(n: number): Bytes {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
}

function u32be(n: number): Bytes {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n);
  return b;
}

// --- Ogg -----------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let k = 0; k < 8; k++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
    table[i] = r >>> 0;
  }
  return table;
})();

/** Ogg's CRC-32: polynomial 0x04C11DB7, initial 0, not reflected, no final xor. */
export function oggCrc(bytes: Uint8Array): number {
  let crc = 0;
  for (const b of bytes) crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ b) & 0xff]) >>> 0;
  return crc;
}

const OGG_SERIAL = 0x6469_6172;
const OGG_BOS = 0x02;
const OGG_EOS = 0x04;
/** A page's segment table has at most this many entries. */
const OGG_SEGMENTS_MAX = 255;

/** A packet's lacing values: 255 per full segment, then the rest (0 when it divides evenly). */
function lacing(length: number): number[] {
  const out = new Array<number>(Math.floor(length / 255)).fill(255);
  out.push(length % 255);
  return out;
}

/** One Ogg page holding whole packets, its CRC filled in. */
function oggPage(
  packets: readonly Uint8Array[],
  flags: number,
  granule: number,
  sequence: number
): Bytes {
  const segments = packets.flatMap((p) => lacing(p.length));
  if (segments.length > OGG_SEGMENTS_MAX)
    throw new Error('too many segments for one page');
  const header = new Uint8Array(27 + segments.length);
  const view = new DataView(header.buffer);
  header.set(ascii('OggS'), 0);
  header[4] = 0;
  header[5] = flags;
  view.setUint32(6, granule % 2 ** 32, true);
  view.setUint32(10, Math.floor(granule / 2 ** 32), true);
  view.setUint32(14, OGG_SERIAL, true);
  view.setUint32(18, sequence, true);
  // CRC at 22 stays 0 while the checksum is computed.
  header[26] = segments.length;
  header.set(segments, 27);
  const page = concat([header, ...packets]);
  new DataView(page.buffer).setUint32(22, oggCrc(page), true);
  return page;
}

/** Samples in one 20 ms Opus packet at 48 kHz. */
const OPUS_FRAME = 960;
/** Audio packets per page. */
const PACKETS_PER_PAGE = 50;

/**
 * An Ogg Opus file around `packets` (each one 20 ms Opus packet, mono, as
 * WebCodecs' AudioEncoder gives them): an OpusHead page (BOS), an OpusTags
 * page, then pages of up to 50 packets, each page's granule position the
 * samples decoded so far (packets × 960, pre-skip included), EOS on the last.
 */
export function muxOggOpus(
  packets: Uint8Array[],
  opts: { preSkip?: number } = {}
): Bytes {
  const head = new Uint8Array(19);
  const view = new DataView(head.buffer);
  head.set(ascii('OpusHead'), 0);
  head[8] = 1; // version
  head[9] = 1; // channels
  view.setUint16(10, opts.preSkip ?? 312, true);
  view.setUint32(12, 48000, true); // input sample rate
  view.setInt16(16, 0, true); // output gain
  head[18] = 0; // channel mapping family
  const vendor = ascii('diary test fixture');
  const tags = concat([ascii('OpusTags'), u32le(vendor.length), vendor, u32le(0)]);

  const pages: Bytes[] = [oggPage([head], OGG_BOS, 0, 0)];
  const last = packets.length === 0;
  pages.push(oggPage([tags], last ? OGG_EOS : 0, 0, 1));
  let done = 0;
  while (done < packets.length) {
    const page: Uint8Array[] = [];
    let segments = 0;
    while (page.length < PACKETS_PER_PAGE && done < packets.length) {
      const need = lacing(packets[done].length).length;
      if (need > OGG_SEGMENTS_MAX) throw new Error('packet too large for one page');
      if (segments + need > OGG_SEGMENTS_MAX) break;
      segments += need;
      page.push(packets[done++]);
    }
    const flags = done === packets.length ? OGG_EOS : 0;
    pages.push(oggPage(page, flags, done * OPUS_FRAME, pages.length));
  }
  return concat(pages);
}

/** libopus's 20 ms silent frame: TOC 0xF8 (CELT fullband, mono, one frame), then 0xFF 0xFE. */
const OPUS_SILENCE = Uint8Array.of(0xf8, 0xff, 0xfe);

/** A small Ogg Opus file: OpusHead, OpusTags, then one page of 50 silent 20 ms packets (1 s). */
export function oggOpus(): Bytes {
  return muxOggOpus(Array.from({ length: PACKETS_PER_PAGE }, () => OPUS_SILENCE));
}

/** An Ogg Vorbis start: a BOS page holding a Vorbis identification header. */
export function oggVorbis(): Bytes {
  const id = new Uint8Array(30);
  const view = new DataView(id.buffer);
  id[0] = 1;
  id.set(ascii('vorbis'), 1);
  view.setUint32(7, 0, true); // version
  id[11] = 1; // channels
  view.setUint32(12, 44100, true);
  view.setUint32(20, 128000, true); // nominal bitrate
  id[28] = 0xb8; // block sizes 256 and 2048
  id[29] = 1; // framing
  return concat([
    oggPage([id], OGG_BOS, 0, 0),
    oggPage([new Uint8Array(40)], OGG_EOS, 0, 1),
  ]);
}

// --- WAV -----------------------------------------------------------------------

const WAV_RATE = 48000;
const WAV_SUBFORMAT_TAIL = Uint8Array.of(
  0x00,
  0x00,
  0x00,
  0x00,
  0x10,
  0x00,
  0x80,
  0x00,
  0x00,
  0xaa,
  0x00,
  0x38,
  0x9b,
  0x71
);

/**
 * A WAV file of a 440 Hz tone at amplitude 0.01 (default: 16-bit PCM, mono,
 * 1 s at 48 kHz). `float` writes 32-bit IEEE float samples (tag 3). `tag`
 * overrides the format code written (in an extensible header, the sub-format)
 * to make files the diary refuses; the samples stay PCM-shaped.
 */
export function wav(
  opts: {
    bits?: 16 | 24 | 32;
    float?: boolean;
    channels?: 1 | 2;
    extensible?: boolean;
    tag?: number;
    seconds?: number;
  } = {}
): Bytes {
  const float = opts.float ?? false;
  const bits = float ? 32 : (opts.bits ?? 16);
  const channels = opts.channels ?? 1;
  const frames = Math.round(WAV_RATE * (opts.seconds ?? 1));
  const width = bits / 8;
  const data = new Uint8Array(frames * channels * width);
  const view = new DataView(data.buffer);
  for (let i = 0; i < frames; i++) {
    const s = 0.01 * Math.sin((2 * Math.PI * 440 * i) / WAV_RATE);
    for (let c = 0; c < channels; c++) {
      const at = (i * channels + c) * width;
      if (float) view.setFloat32(at, s, true);
      else if (bits === 16) view.setInt16(at, Math.round(s * 0x7fff), true);
      else if (bits === 32) view.setInt32(at, Math.round(s * 0x7fffffff), true);
      else {
        const v = Math.round(s * 0x7fffff) & 0xffffff;
        data[at] = v & 0xff;
        data[at + 1] = (v >> 8) & 0xff;
        data[at + 2] = (v >> 16) & 0xff;
      }
    }
  }
  const code = opts.tag ?? (float ? 3 : 1);
  const blockAlign = channels * width;
  const common = concat([
    u16le(opts.extensible ? 0xfffe : code),
    u16le(channels),
    u32le(WAV_RATE),
    u32le(WAV_RATE * blockAlign),
    u16le(blockAlign),
    u16le(bits),
  ]);
  const fmt = opts.extensible
    ? concat([
        common,
        u16le(22), // extension size
        u16le(bits), // valid bits per sample
        u32le(channels === 1 ? 0x4 : 0x3), // channel mask
        u16le(code),
        WAV_SUBFORMAT_TAIL,
      ])
    : common;
  const body = concat([
    ascii('WAVE'),
    ascii('fmt '),
    u32le(fmt.length),
    fmt,
    ascii('data'),
    u32le(data.length),
    data,
  ]);
  return concat([ascii('RIFF'), u32le(body.length), body]);
}

// --- MP3 -----------------------------------------------------------------------

/**
 * Silent MP3 frames: a 4-byte header then zeros. MPEG-1 Layer III, 128 kbit/s,
 * 44.1 kHz, mono (`FF FB 90 C4`, 417 bytes a frame); with `mpeg2`, MPEG-2
 * Layer III, 64 kbit/s, 22.05 kHz, mono (`FF F3 80 C4`, 208 bytes). `id3`
 * puts a small ID3v2.4 tag first. Default 40 frames (about 1 s).
 */
export function mp3(
  opts: { id3?: boolean; mpeg2?: boolean; frames?: number } = {}
): Bytes {
  const size = opts.mpeg2 ? 208 : 417;
  const header = opts.mpeg2 ? [0xff, 0xf3, 0x80, 0xc4] : [0xff, 0xfb, 0x90, 0xc4];
  const frames = opts.frames ?? 40;
  const out = new Uint8Array(frames * size);
  for (let i = 0; i < frames; i++) out.set(header, i * size);
  if (!opts.id3) return out;
  // ID3v2.4 with one TIT2 frame and padding; the size is sync-safe.
  const title = concat([
    ascii('TIT2'),
    u32be(6),
    u16le(0),
    Uint8Array.of(3),
    ascii('tone'),
  ]);
  const tagBody = concat([title, new Uint8Array(100)]);
  const n = tagBody.length;
  const tagHeader = Uint8Array.of(
    ...ascii('ID3'),
    4,
    0,
    0,
    (n >> 21) & 0x7f,
    (n >> 14) & 0x7f,
    (n >> 7) & 0x7f,
    n & 0x7f
  );
  return concat([tagHeader, tagBody, out]);
}

// --- FLAC ----------------------------------------------------------------------

/** A FLAC stream head: `fLaC` and a STREAMINFO block (48 kHz, mono, 16-bit); no frames. */
export function flac(): Bytes {
  const info = new Uint8Array(34);
  const view = new DataView(info.buffer);
  view.setUint16(0, 4096); // min block size
  view.setUint16(2, 4096); // max block size
  // 20 bits rate, 3 bits channels-1, 5 bits bits-1, 36 bits total samples.
  info[10] = (48000 >> 12) & 0xff;
  info[11] = (48000 >> 4) & 0xff;
  info[12] = ((48000 & 0x0f) << 4) | (0 << 1) | (15 >> 4);
  info[13] = (15 & 0x0f) << 4;
  return concat([ascii('fLaC'), Uint8Array.of(0x80, 0, 0, 34), info]);
}

// --- ISO BMFF (MP4, M4A, HEIC) -------------------------------------------------

function box(type: string, ...children: Uint8Array[]): Bytes {
  const body = concat(children);
  return concat([u32be(8 + body.length), ascii(type), body]);
}

const fullBoxHead = () => new Uint8Array(4);

type Size = { w: number; h: number };

/** A `tkhd`, all zeros but its version, and with `size` its matrix, width and height. */
function tkhd(long: boolean, size?: Size, turned?: boolean): Bytes {
  const body = new Uint8Array(long ? 96 : 84);
  body[0] = long ? 1 : 0;
  if (size) {
    const view = new DataView(body.buffer);
    const matrix = long ? 52 : 40; // a, b, u, c, d, v, x, y, w
    if (turned) {
      view.setUint32(matrix + 4, 0x00010000);
      view.setUint32(matrix + 12, 0xffff0000);
    } else {
      view.setUint32(matrix, 0x00010000);
      view.setUint32(matrix + 16, 0x00010000);
    }
    view.setUint32(matrix + 36, size.w * 2 ** 16); // 16.16 fixed point
    view.setUint32(matrix + 40, size.h * 2 ** 16);
  }
  return box('tkhd', body);
}

/** An `mvhd`, all zeros but its version, timescale and duration. */
function mvhd(long: boolean, timescale: number, duration: number): Bytes {
  const body = new Uint8Array(long ? 112 : 100);
  const view = new DataView(body.buffer);
  if (long) {
    body[0] = 1;
    view.setUint32(20, timescale);
    view.setBigUint64(24, BigInt(duration));
  } else {
    view.setUint32(12, timescale);
    view.setUint32(16, duration);
  }
  return box('mvhd', body);
}

function trak(handler: 'soun' | 'vide', format: string, head: Bytes): Bytes {
  const hdlr = box(
    'hdlr',
    fullBoxHead(),
    new Uint8Array(4), // pre_defined
    ascii(handler),
    new Uint8Array(12), // reserved
    ascii('fixture\0')
  );
  const entry = box(format, new Uint8Array(28));
  const stsd = box('stsd', fullBoxHead(), u32be(1), entry);
  const stbl = box('stbl', stsd, box('stts', fullBoxHead(), u32be(0)));
  const minf = box(
    'minf',
    box(handler === 'soun' ? 'smhd' : 'vmhd', new Uint8Array(8)),
    stbl
  );
  const mdhd = box('mdhd', fullBoxHead(), new Uint8Array(20));
  return box('trak', head, box('mdia', mdhd, hdlr, minf));
}

/**
 * An M4A/MP4 skeleton: `ftyp`, `moov` with its tracks, an `mdat` of zeros.
 * `codec` is the sound track's sample entry (default `mp4a`); `video` adds an
 * `avc1` track first; `sound: false` leaves the sound track out. `size` is the
 * video track's picture as stored, `turned` its matrix a quarter turn (an
 * upright phone video); `duration` is in units of `timescale` a second
 * (default 1000); `long` writes the 64-bit header boxes. `mdat` is the bytes
 * of media (default 16), and `moovLast` puts them before the `moov`, as a
 * phone writes its files.
 */
export function m4a(
  opts: {
    codec?: 'mp4a' | 'alac';
    video?: boolean;
    sound?: boolean;
    size?: Size;
    turned?: boolean;
    duration?: number;
    timescale?: number;
    long?: boolean;
    mdat?: number;
    moovLast?: boolean;
  } = {}
): Bytes {
  const long = opts.long ?? false;
  const traks: Uint8Array[] = [];
  if (opts.video) traks.push(trak('vide', 'avc1', tkhd(long, opts.size, opts.turned)));
  if (opts.sound ?? true) traks.push(trak('soun', opts.codec ?? 'mp4a', tkhd(long)));
  const brand = opts.video ? 'isom' : 'M4A ';
  const ftyp = box('ftyp', ascii(brand), u32be(0), ascii(brand), ascii('mp42'));
  const timescale = opts.timescale ?? (opts.duration === undefined ? 0 : 1000);
  const moov = box('moov', mvhd(long, timescale, opts.duration ?? 0), ...traks);
  // Not through box(), which would copy a large body twice more.
  const media = new Uint8Array(opts.mdat ?? 16);
  const mdat = [u32be(8 + media.length), ascii('mdat'), media];
  return concat(
    opts.moovLast
      ? [ftyp, box('free'), ...mdat, moov]
      : [ftyp, box('free'), moov, ...mdat]
  );
}

/** A HEIC image skeleton: `ftyp heic` and a `meta` box; no `moov`. */
export function heic(): Bytes {
  const ftyp = box('ftyp', ascii('heic'), u32be(0), ascii('mif1'), ascii('heic'));
  const hdlr = box(
    'hdlr',
    fullBoxHead(),
    new Uint8Array(4),
    ascii('pict'),
    new Uint8Array(13)
  );
  return concat([
    ftyp,
    box('meta', fullBoxHead(), hdlr),
    box('mdat', new Uint8Array(16)),
  ]);
}

// --- WebM / Matroska -----------------------------------------------------------

function ebmlSize(n: number): Bytes {
  if (n < 0x7f) return Uint8Array.of(0x80 | n);
  if (n < 0x3fff) return Uint8Array.of(0x40 | (n >> 8), n & 0xff);
  return concat([Uint8Array.of(0x10 | ((n >>> 24) & 0x0f)), u32be(n).subarray(1)]);
}

function ebml(id: number[], ...children: Uint8Array[]): Bytes {
  const body = concat(children);
  return concat([Uint8Array.from(id), ebmlSize(body.length), body]);
}

const UNKNOWN_SIZE = Uint8Array.of(0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff);

/**
 * A WebM skeleton: EBML header (DocType `webm`, or `matroska`), a Segment of
 * unknown size (as MediaRecorder writes it) with Info, Tracks and one Cluster.
 * The sound track's codec is `A_OPUS` by default; `video` adds a VP8 track first;
 * `sound: false` leaves the sound track out. `size` is the video track's picture,
 * `seconds` the length its Info gives.
 */
export function webm(
  opts: {
    video?: boolean;
    codec?: 'A_OPUS' | 'A_VORBIS';
    docType?: 'webm' | 'matroska';
    sound?: boolean;
    size?: Size;
    seconds?: number;
  } = {}
): Bytes {
  const header = ebml(
    [0x1a, 0x45, 0xdf, 0xa3],
    ebml([0x42, 0x86], Uint8Array.of(1)), // EBMLVersion
    ebml([0x42, 0xf7], Uint8Array.of(1)), // EBMLReadVersion
    ebml([0x42, 0xf2], Uint8Array.of(4)), // EBMLMaxIDLength
    ebml([0x42, 0xf3], Uint8Array.of(8)), // EBMLMaxSizeLength
    ebml([0x42, 0x82], ascii(opts.docType ?? 'webm')),
    ebml([0x42, 0x87], Uint8Array.of(4)), // DocTypeVersion
    ebml([0x42, 0x85], Uint8Array.of(2)) // DocTypeReadVersion
  );
  const entries: Uint8Array[] = [];
  const track = (n: number, type: number, codec: string, ...more: Uint8Array[]) =>
    ebml(
      [0xae],
      ebml([0xd7], Uint8Array.of(n)), // TrackNumber
      ebml([0x83], Uint8Array.of(type)), // TrackType
      ebml([0x86], ascii(codec)), // CodecID
      ...more
    );
  if (opts.video) {
    const picture = opts.size && [
      ebml(
        [0xe0], // Video
        ebml([0xb0], u32be(opts.size.w)), // PixelWidth
        ebml([0xba], u32be(opts.size.h)) // PixelHeight
      ),
    ];
    entries.push(track(entries.length + 1, 1, 'V_VP8', ...(picture ?? [])));
  }
  if (opts.sound ?? true) {
    entries.push(track(entries.length + 1, 2, opts.codec ?? 'A_OPUS'));
  }
  const facts = [ebml([0x2a, 0xd7, 0xb1], u32be(1000000).subarray(1))]; // TimestampScale
  if (opts.seconds !== undefined) {
    const ms = new Uint8Array(8);
    new DataView(ms.buffer).setFloat64(0, opts.seconds * 1000);
    facts.push(ebml([0x44, 0x89], ms)); // Duration
  }
  const info = ebml([0x15, 0x49, 0xa9, 0x66], ...facts);
  const tracks = ebml([0x16, 0x54, 0xae, 0x6b], ...entries);
  const cluster = ebml([0x1f, 0x43, 0xb6, 0x75], ebml([0xe7], Uint8Array.of(0)));
  return concat([
    header,
    Uint8Array.of(0x18, 0x53, 0x80, 0x67),
    UNKNOWN_SIZE,
    info,
    tracks,
    cluster,
  ]);
}

// --- Other sound formats the diary refuses ------------------------------------

/** ADTS AAC (`.aac`): a few 7-byte headers (AAC LC, 44.1 kHz, mono) and zeros. */
export function adts(): Bytes {
  const size = 32;
  const frame = new Uint8Array(size);
  frame.set([
    0xff,
    0xf1,
    0x50,
    0x40 | (size >> 11),
    (size >> 3) & 0xff,
    ((size & 7) << 5) | 0x1f,
    0xfc,
  ]);
  return concat([frame, frame, frame, frame]);
}

/** AMR narrowband (`.amr`): its magic and a few silent (NO_DATA) frames. */
export function amr(): Bytes {
  return concat([ascii('#!AMR\n'), new Uint8Array(10).fill(0x7c)]);
}

/** Core Audio Format (`.caf`): `caff`, version 1, and a `desc` chunk for AAC. */
export function caf(): Bytes {
  const desc = new Uint8Array(32);
  const view = new DataView(desc.buffer);
  view.setFloat64(0, 44100);
  desc.set(ascii('aac '), 8);
  view.setUint32(28, 1); // channels
  return concat([
    ascii('caff'),
    Uint8Array.of(0, 1, 0, 0),
    ascii('desc'),
    u32be(0),
    u32be(desc.length),
    desc,
  ]);
}
