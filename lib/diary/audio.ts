/**
 * Diary audio and video files (docs/diary.md): which ones the diary takes,
 * judged by their bytes alone. A file is stored byte for byte, so this is the
 * only look the server takes at it; nothing here decodes sound or picture.
 *
 * Taken are the containers and codecs both Chrome and Safari's engine were
 * seen to play from a blob URL: Ogg Opus (WhatsApp voice notes), MP3 (MPEG-1
 * or MPEG-2 Layer III), WAV (16- or 24-bit PCM, 32-bit float; mono or
 * stereo), FLAC, MP4/M4A with AAC, and WebM with Opus. A file with a video
 * track (MP4, WebM) is kept whole and played as sound. Everything else is
 * refused, Ogg Vorbis, ALAC, AMR, ADTS `.aac`, CAF and Matroska included.
 *
 * The bytes come from an agent link, so they are treated as hostile: every
 * read is bounds-checked, containers are walked with loops, never recursion,
 * at most ELEMENTS_MAX boxes, chunks or elements are looked at, and malformed
 * input is answered with null, never an exception. A file whose first bytes
 * name a container (Ogg, RIFF, FLAC, ISO BMFF, EBML) is judged by that
 * container's rule alone; only other files are searched for MP3 frames.
 *
 * A video an agent sends (add_entry `video`) is judged by the same walks:
 * sniffVideo takes MP4 and WebM that have a picture, without sound or with
 * sound sniffAudio takes. It also reads the length and picture size their
 * headers give; one that is missing, malformed or unusable is 0 and never a
 * reason to refuse the file.
 */
import type { DiaryAudioType, DiaryVideoType } from '@/lib/diary/schema';

/** Why a file was refused; an agent can relay it as is. */
export const NOT_AUDIO =
  'not an audio file the diary can play (send Ogg Opus, MP3, M4A or MP4 with AAC, WAV, WebM with Opus, or FLAC)';

/** Why a video was refused; an agent can relay it as is. */
export const NOT_VIDEO =
  'not a video the diary can play (send MP4 or WebM; sound, if any, must be AAC in MP4 or Opus in WebM)';

/** A video's type, its length in ms and its picture size as shown; 0 when unknown. */
export type VideoInfo = { t: DiaryVideoType; ms: number; w: number; h: number };

/** The most container elements (boxes, chunks, EBML elements) one sniff visits. */
const ELEMENTS_MAX = 10_000;

/** How far past an ID3 tag the first MP3 frame header may start. */
const MP3_SEARCH = 4096;

/** The longest length and largest side a sealed entry holds (diaryVideoRefSchema). */
const MS_MAX = 86_400_000;
const SIDE_MAX = 100_000;
/** The widest picture the timeline lays out is this many to one; the tallest, one to this. */
const RATIO_MAX = 4;

/**
 * What an MP4's or WebM's headers say: which tracks it has, every sound track
 * looked at being one the diary plays, and its length and picture size as
 * written, which may be 0, absurd or not a number.
 */
type Movie = { video: boolean; sound: boolean; ms: number; w: number; h: number };

/** Whether `bytes` hold the ASCII text `s` at `at`. */
function has(bytes: Uint8Array, at: number, s: string): boolean {
  if (at < 0 || at + s.length > bytes.length) return false;
  for (let i = 0; i < s.length; i++) if (bytes[at + i] !== s.charCodeAt(i)) return false;
  return true;
}

// Callers check `at + 2` or `at + 4 <= bytes.length` before these reads.
const u16le = (b: Uint8Array, at: number) => b[at] | (b[at + 1] << 8);
const u32le = (b: Uint8Array, at: number) =>
  (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;
const u32be = (b: Uint8Array, at: number) =>
  ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;

const isMp4 = (b: Uint8Array) => has(b, 4, 'ftyp');
const isEbml = (b: Uint8Array) => b.length >= 4 && u32be(b, 0) === 0x1a45dfa3;

/** The audio type `bytes` are, by their container and codec; null for anything else. */
export function sniffAudio(bytes: Uint8Array): DiaryAudioType | null {
  if (has(bytes, 0, 'OggS')) return oggOpus(bytes);
  if (has(bytes, 0, 'RIFF')) return has(bytes, 8, 'WAVE') ? wav(bytes) : null;
  if (has(bytes, 0, 'fLaC')) return 'audio/flac';
  if (isMp4(bytes)) {
    const movie = mp4(bytes);
    if (!movie?.sound) return null;
    return movie.video ? 'video/mp4' : 'audio/mp4';
  }
  if (isEbml(bytes)) {
    const movie = webm(bytes);
    if (!movie?.sound) return null;
    return movie.video ? 'video/webm' : 'audio/webm';
  }
  return mp3(bytes);
}

/**
 * The video `bytes` are: an MP4 or WebM with a video track, silent or with
 * sound sniffAudio takes; null for anything else. Its length and size are
 * whole numbers a sealed entry can hold, or 0.
 */
export function sniffVideo(bytes: Uint8Array): VideoInfo | null {
  const mp4File = isMp4(bytes);
  const movie = mp4File ? mp4(bytes) : isEbml(bytes) ? webm(bytes) : null;
  if (!movie?.video) return null;
  const { ms, w, h } = movie;
  const timed = ms >= 1 && ms <= MS_MAX; // false for NaN
  const sized =
    w >= 1 &&
    h >= 1 &&
    w <= SIDE_MAX &&
    h <= SIDE_MAX &&
    w <= h * RATIO_MAX &&
    h <= w * RATIO_MAX;
  return {
    t: mp4File ? 'video/mp4' : 'video/webm',
    ms: timed ? ms : 0,
    w: sized ? w : 0,
    h: sized ? h : 0,
  };
}

// --- Ogg --------------------------------------------------------------------------

/** The first page starts a stream (BOS) and its first packet is an OpusHead. */
function oggOpus(b: Uint8Array): DiaryAudioType | null {
  if (b.length < 27 || b[4] !== 0 || (b[5] & 0x02) === 0) return null;
  const segments = b[26];
  return segments >= 1 && has(b, 27 + segments, 'OpusHead') ? 'audio/ogg' : null;
}

// --- WAV --------------------------------------------------------------------------

const WAV_PCM = 1;
const WAV_FLOAT = 3;
const WAV_EXTENSIBLE = 0xfffe;

/** The `fmt ` chunk says PCM of 16 or 24 bits or float of 32, in one or two channels. */
function wav(b: Uint8Array): DiaryAudioType | null {
  let at = 12;
  for (let visits = 1; at + 8 <= b.length && visits <= ELEMENTS_MAX; visits++) {
    const size = u32le(b, at + 4);
    if (has(b, at, 'fmt ')) {
      const fmt = at + 8;
      if (size < 16 || fmt + 16 > b.length) return null;
      let tag = u16le(b, fmt);
      if (tag === WAV_EXTENSIBLE) {
        // The sub-format GUID starts at 24; its first two bytes are the format code.
        if (size < 26 || fmt + 26 > b.length) return null;
        tag = u16le(b, fmt + 24);
      }
      const channels = u16le(b, fmt + 2);
      const bits = u16le(b, fmt + 14);
      const coded =
        (tag === WAV_PCM && (bits === 16 || bits === 24)) ||
        (tag === WAV_FLOAT && bits === 32);
      return coded && (channels === 1 || channels === 2) ? 'audio/wav' : null;
    }
    at += 8 + size + (size & 1);
  }
  return null;
}

// --- MP3 --------------------------------------------------------------------------

const MPEG1_KBPS = [32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MPEG2_KBPS = [8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
const MPEG1_RATES = [44100, 48000, 32000];
const MPEG2_RATES = [22050, 24000, 16000];

/**
 * The MPEG-1 or MPEG-2 Layer III frame header at `at`: its length in bytes,
 * and a key that is equal for frames of the same version, layer and sample
 * rate. Null when there is none.
 */
function mpegFrame(b: Uint8Array, at: number): { length: number; key: number } | null {
  if (at + 4 > b.length || b[at] !== 0xff || (b[at + 1] & 0xe0) !== 0xe0) return null;
  const b1 = b[at + 1];
  const b2 = b[at + 2];
  const version = (b1 >> 3) & 3; // 3: MPEG-1, 2: MPEG-2
  const layer = (b1 >> 1) & 3; // 1: Layer III
  const bitrate = b2 >> 4;
  const rate = (b2 >> 2) & 3;
  if ((version !== 3 && version !== 2) || layer !== 1) return null;
  if (bitrate < 1 || bitrate > 14 || rate > 2) return null;
  const mpeg1 = version === 3;
  const kbps = (mpeg1 ? MPEG1_KBPS : MPEG2_KBPS)[bitrate - 1];
  const hz = (mpeg1 ? MPEG1_RATES : MPEG2_RATES)[rate];
  const padding = (b2 >> 1) & 1;
  const length = Math.floor(((mpeg1 ? 144 : 72) * kbps * 1000) / hz) + padding;
  return { length, key: ((b1 & 0x1e) << 8) | (b2 & 0x0c) };
}

/**
 * After an optional ID3v2 tag, a frame header within MP3_SEARCH bytes whose
 * length lands on another header of the same kind, or exactly on the end.
 */
function mp3(b: Uint8Array): DiaryAudioType | null {
  let start = 0;
  if (has(b, 0, 'ID3')) {
    if (b.length < 10) return null;
    const size =
      ((b[6] & 0x7f) << 21) |
      ((b[7] & 0x7f) << 14) |
      ((b[8] & 0x7f) << 7) |
      (b[9] & 0x7f);
    start = 10 + size + (b[5] & 0x10 ? 10 : 0);
  }
  const last = Math.min(start + MP3_SEARCH, b.length - 4);
  for (let at = start; at <= last; at++) {
    const frame = mpegFrame(b, at);
    if (!frame) continue;
    const next = at + frame.length;
    if (next === b.length) return 'audio/mpeg';
    if (mpegFrame(b, next)?.key === frame.key) return 'audio/mpeg';
  }
  return null;
}

// --- MP4 --------------------------------------------------------------------------

type Box = { type: string; body: number; end: number };

/** The length in ms an `mvhd` box gives, rounded; 0 when unknown or malformed. */
function mp4Length(b: Uint8Array, { body, end }: Box): number {
  const version = b[body];
  let timescale = 0;
  let duration = 0;
  if (version === 0 && body + 20 <= end) {
    timescale = u32be(b, body + 12);
    duration = u32be(b, body + 16);
    if (duration === 0xffffffff) return 0; // the "unknown" marker
  } else if (version === 1 && body + 32 <= end) {
    timescale = u32be(b, body + 20);
    const high = u32be(b, body + 24);
    if (high > 0x1fffff) return 0; // past 2^53, the all-ones "unknown" marker included
    duration = high * 2 ** 32 + u32be(b, body + 28);
  }
  return timescale > 0 ? Math.round((duration * 1000) / timescale) : 0;
}

/**
 * The picture size a `tkhd` box gives, its sides swapped when its matrix is a
 * quarter turn, as an upright phone writes; 0 × 0 when malformed.
 */
function mp4Size(b: Uint8Array, { body, end }: Box): { w: number; h: number } {
  const version = b[body];
  // Version 1 holds 64-bit times, so its matrix (a, b, u, c, d, …) starts later.
  const matrix = body + (version === 1 ? 52 : 40);
  if (version > 1 || matrix + 44 > end) return { w: 0, h: 0 };
  const w = u32be(b, matrix + 36) >>> 16; // 16.16 fixed point
  const h = u32be(b, matrix + 40) >>> 16;
  const turned =
    u32be(b, matrix) === 0 &&
    u32be(b, matrix + 4) !== 0 &&
    u32be(b, matrix + 12) !== 0 &&
    u32be(b, matrix + 16) === 0;
  return turned ? { w: h, h: w } : { w, h };
}

/**
 * An ISO BMFF file (MP4, M4A) with a `moov` whose sound tracks, if any, are
 * all AAC (`mp4a`): its tracks, the length its `mvhd` gives and the size of its
 * first video track. HEIC (no `moov`), ALAC and AMR are refused.
 */
function mp4(b: Uint8Array): Movie | null {
  let visits = 0;
  /**
   * The whole boxes in [from, to), up to the first one that is malformed,
   * or up to and including the first of type `last`.
   */
  const boxes = (from: number, to: number, last?: string): Box[] => {
    const out: Box[] = [];
    for (let at = from; at + 8 <= to && ++visits <= ELEMENTS_MAX;) {
      let size = u32be(b, at);
      let body = at + 8;
      if (size === 1) {
        if (at + 16 > to) break;
        size = u32be(b, at + 8) * 2 ** 32 + u32be(b, at + 12);
        body = at + 16;
      } else if (size === 0) {
        size = to - at;
      }
      if (size < body - at || at + size > to) break;
      const type = String.fromCharCode(b[at + 4], b[at + 5], b[at + 6], b[at + 7]);
      out.push({ type, body, end: at + size });
      if (type === last) break;
      at += size;
    }
    return out;
  };
  const child = (parent: Box | undefined, type: string) =>
    parent && boxes(parent.body, parent.end).find((x) => x.type === type);

  // The top level is walked to `moov` only: what follows it (a fragmented
  // file's moof and mdat, one pair per 100 ms) never counts against the limit.
  const moov = boxes(0, b.length, 'moov').find((x) => x.type === 'moov');
  if (!moov) return null;
  let sound = false;
  let video = false;
  let size = { w: 0, h: 0 };
  const inMoov = boxes(moov.body, moov.end);
  for (const trak of inMoov) {
    if (trak.type !== 'trak') continue;
    const inTrak = boxes(trak.body, trak.end);
    const mdia = inTrak.find((x) => x.type === 'mdia');
    const hdlr = child(mdia, 'hdlr');
    if (!hdlr || hdlr.body + 12 > hdlr.end) continue;
    if (!video && has(b, hdlr.body + 8, 'vide')) {
      video = true;
      const tkhd = inTrak.find((x) => x.type === 'tkhd');
      if (tkhd) size = mp4Size(b, tkhd);
    }
    if (!has(b, hdlr.body + 8, 'soun')) continue;
    const stsd = child(child(child(mdia, 'minf'), 'stbl'), 'stsd');
    if (!stsd || stsd.body + 16 > stsd.end || !has(b, stsd.body + 12, 'mp4a'))
      return null;
    sound = true;
  }
  if (visits > ELEMENTS_MAX) return null;
  const mvhd = inMoov.find((x) => x.type === 'mvhd');
  return { video, sound, ms: mvhd ? mp4Length(b, mvhd) : 0, ...size };
}

// --- WebM -------------------------------------------------------------------------

const EBML_DOC_TYPE = 0x4282;
const SEGMENT = 0x18538067;
const INFO = 0x1549a966;
const TIMESTAMP_SCALE = 0x2ad7b1;
const DURATION = 0x4489;
const TRACKS = 0x1654ae6b;
const CLUSTER = 0x1f43b675;
const TRACK_ENTRY = 0xae;
const TRACK_TYPE = 0x83;
const CODEC_ID = 0x86;
const VIDEO = 0xe0;
const PIXEL_WIDTH = 0xb0;
const PIXEL_HEIGHT = 0xba;
const TRACK_VIDEO = 1;
const TRACK_AUDIO = 2;

/** An EBML element: its ID, where its body starts, and its end (null: unknown size). */
type Element = { id: number; body: number; end: number | null };
/** An element of known size, wholly inside what holds it. */
type WholeElement = Element & { end: number };

/** The element whose header starts at `at`, the header within `to`; null when malformed. */
function element(b: Uint8Array, at: number, to: number): Element | null {
  const first = b[at];
  if (at >= to || first === 0) return null;
  const idLength = Math.clz32(first) - 23; // 1 for 0x80..0xFF, 4 for 0x10..0x1F
  if (idLength > 4 || at + idLength >= to) return null;
  let id = 0;
  for (let i = 0; i < idLength; i++) id = id * 256 + b[at + i];
  const s = at + idLength;
  const sizeFirst = b[s];
  if (sizeFirst === 0) return null;
  const sizeLength = Math.clz32(sizeFirst) - 23;
  if (s + sizeLength > to) return null;
  const mask = 0xff >> sizeLength;
  let size = sizeFirst & mask;
  let unknown = size === mask;
  for (let i = 1; i < sizeLength; i++) {
    size = size * 256 + b[s + i];
    unknown &&= b[s + i] === 0xff;
  }
  const body = s + sizeLength;
  return { id, body, end: unknown ? null : body + size };
}

/** The element at `at`, of known size and wholly inside `to`; null otherwise. */
function wholeElement(b: Uint8Array, at: number, to: number): WholeElement | null {
  const el = element(b, at, to);
  return el && el.end !== null && el.end <= to ? { ...el, end: el.end } : null;
}

/** An unsigned element's value; callers cap how many bytes it may have. */
function uint(b: Uint8Array, el: WholeElement): number {
  let n = 0;
  for (let i = el.body; i < el.end; i++) n = n * 256 + b[i];
  return n;
}

/** Longest string element read: DocType and CodecID are a few bytes. */
const TEXT_MAX = 64;

/**
 * The text of a string element, trailing NUL padding dropped; '' (which
 * matches nothing) when longer than TEXT_MAX.
 */
function text(b: Uint8Array, el: WholeElement): string {
  let end = el.end;
  while (end > el.body && b[end - 1] === 0) end--;
  if (end - el.body > TEXT_MAX) return '';
  return String.fromCharCode(...b.subarray(el.body, end));
}

/** The length in ms an Info element gives, rounded; 0 when it gives none or is malformed. */
function webmLength(b: Uint8Array, info: WholeElement): number {
  let scale = 1_000_000; // nanoseconds a tick, EBML's default
  let duration = 0;
  let visits = 0;
  for (let at = info.body; at < info.end;) {
    const el = ++visits > ELEMENTS_MAX ? null : wholeElement(b, at, info.end);
    if (!el) return 0;
    at = el.end;
    const length = el.end - el.body;
    if (el.id === TIMESTAMP_SCALE) {
      if (length > 8) return 0;
      scale = uint(b, el);
    } else if (el.id === DURATION) {
      if (length !== 4 && length !== 8) return 0;
      const view = new DataView(b.buffer, b.byteOffset + el.body, length);
      duration = length === 4 ? view.getFloat32(0) : view.getFloat64(0);
    }
  }
  return Math.round((duration * scale) / 1e6);
}

/** The pixel size a track's Video element gives; 0 × 0 when malformed. */
function webmSize(b: Uint8Array, video: WholeElement): { w: number; h: number } {
  let w = 0;
  let h = 0;
  let visits = 0;
  for (let at = video.body; at < video.end;) {
    const el = ++visits > ELEMENTS_MAX ? null : wholeElement(b, at, video.end);
    if (!el) return { w: 0, h: 0 };
    at = el.end;
    if (el.end - el.body > 4) continue;
    if (el.id === PIXEL_WIDTH) w = uint(b, el);
    else if (el.id === PIXEL_HEIGHT) h = uint(b, el);
  }
  return { w, h };
}

/**
 * A WebM (DocType `webm`, not `matroska`) whose Segment reaches its Tracks
 * before any Cluster, the first sound track there, if any, being Opus: its
 * tracks, the length its Info gives when that comes before the Tracks, and the
 * size of its first video track.
 */
function webm(b: Uint8Array): Movie | null {
  // Only the elements that decide whether the file is taken count here: the
  // walks for length and size, one of each a file, have limits of their own.
  let visits = 0;
  const whole = (at: number, to: number): WholeElement | null =>
    ++visits > ELEMENTS_MAX ? null : wholeElement(b, at, to);

  const header = whole(0, b.length);
  if (!header) return null;
  let docType = 'matroska'; // EBML's default when the header names none
  for (let at = header.body; at < header.end;) {
    const el = whole(at, header.end);
    if (!el) return null;
    if (el.id === EBML_DOC_TYPE) docType = text(b, el);
    at = el.end;
  }
  if (docType !== 'webm') return null;

  // Top level: skip to the Segment.
  let segment: Element | null = null;
  for (let at = header.end; at < b.length && !segment;) {
    if (++visits > ELEMENTS_MAX) return null;
    const el = element(b, at, b.length);
    if (!el) return null;
    if (el.id === SEGMENT) segment = el;
    else if (el.end === null || el.end > b.length) return null;
    else at = el.end;
  }
  if (!segment) return null;

  // In the Segment (its size often unknown, or past a cut-off end): Tracks before any Cluster.
  const segmentEnd = Math.min(segment.end ?? b.length, b.length);
  let info: WholeElement | null = null;
  let tracks: WholeElement | null = null;
  for (let at = segment.body; at < segmentEnd && !tracks;) {
    if (++visits > ELEMENTS_MAX) return null;
    const el = element(b, at, segmentEnd);
    if (!el || el.id === CLUSTER || el.end === null || el.end > segmentEnd) return null;
    if (el.id === TRACKS) tracks = { ...el, end: el.end };
    else if (el.id === INFO) info ??= { ...el, end: el.end };
    at = el.end;
  }
  if (!tracks) return null;

  let video = false;
  let size = { w: 0, h: 0 };
  let firstSound: string | null = null;
  for (let at = tracks.body; at < tracks.end;) {
    const entry = whole(at, tracks.end);
    if (!entry) return null;
    at = entry.end;
    if (entry.id !== TRACK_ENTRY) continue;
    let type = 0;
    let codec = '';
    let picture: WholeElement | null = null;
    for (let p = entry.body; p < entry.end;) {
      const el = whole(p, entry.end);
      if (!el) return null;
      p = el.end;
      if (el.id === CODEC_ID) codec = text(b, el);
      if (el.id === TRACK_TYPE && el.end - el.body <= 8) type = uint(b, el);
      if (el.id === VIDEO) picture = el;
    }
    if (type === TRACK_VIDEO && !video) {
      video = true;
      if (picture) size = webmSize(b, picture);
    }
    if (type === TRACK_AUDIO) firstSound ??= codec;
  }
  if (firstSound !== null && firstSound !== 'A_OPUS') return null;
  const ms = info ? webmLength(b, info) : 0;
  return { video, sound: firstSound !== null, ms, ...size };
}
