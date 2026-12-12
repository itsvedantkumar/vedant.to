/**
 * Diary audio files (docs/diary.md): which ones the diary takes, judged by
 * their bytes alone. An audio file is stored byte for byte, so this is the
 * only look the server takes at it; nothing here decodes sound.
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
 * A video an agent links (add_entry `video`) is judged by the same rules:
 * sniffVideo takes MP4 with AAC and WebM with Opus that have a picture.
 */
import type { DiaryAudioType, DiaryVideoType } from '@/lib/diary/schema';

/** Why a file was refused; an agent can relay it as is. */
export const NOT_AUDIO =
  'not an audio file the diary can play (send Ogg Opus, MP3, M4A or MP4 with AAC, WAV, WebM with Opus, or FLAC)';

/** Why a linked video was refused; an agent can relay it as is. */
export const NOT_VIDEO =
  'not a video the diary can play (send MP4 with AAC sound, or WebM with Opus sound)';

/** The most container elements (boxes, chunks, EBML elements) one sniff visits. */
const ELEMENTS_MAX = 10_000;

/** How far past an ID3 tag the first MP3 frame header may start. */
const MP3_SEARCH = 4096;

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

/** The audio type `bytes` are, by their container and codec; null for anything else. */
export function sniffAudio(bytes: Uint8Array): DiaryAudioType | null {
  if (has(bytes, 0, 'OggS')) return oggOpus(bytes);
  if (has(bytes, 0, 'RIFF')) return has(bytes, 8, 'WAVE') ? wav(bytes) : null;
  if (has(bytes, 0, 'fLaC')) return 'audio/flac';
  if (has(bytes, 4, 'ftyp')) return mp4(bytes);
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return webm(bytes);
  }
  return mp3(bytes);
}

/**
 * The video type `bytes` are: an MP4 or WebM with a video track and sound
 * sniffAudio takes; null for anything else, a silent video included.
 */
export function sniffVideo(bytes: Uint8Array): DiaryVideoType | null {
  const t = sniffAudio(bytes);
  return t === 'video/mp4' || t === 'video/webm' ? t : null;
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

/**
 * An ISO BMFF file (MP4, M4A) with a `moov` whose sound tracks are all AAC
 * (`mp4a`), at least one of them; `video/mp4` when a video track exists.
 * HEIC (no `moov`), ALAC, AMR and video without sound are refused.
 */
function mp4(b: Uint8Array): DiaryAudioType | null {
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
  for (const trak of boxes(moov.body, moov.end)) {
    if (trak.type !== 'trak') continue;
    const mdia = child(trak, 'mdia');
    const hdlr = child(mdia, 'hdlr');
    if (!hdlr || hdlr.body + 12 > hdlr.end) continue;
    if (has(b, hdlr.body + 8, 'vide')) video = true;
    if (!has(b, hdlr.body + 8, 'soun')) continue;
    const stsd = child(child(child(mdia, 'minf'), 'stbl'), 'stsd');
    if (!stsd || stsd.body + 16 > stsd.end || !has(b, stsd.body + 12, 'mp4a'))
      return null;
    sound = true;
  }
  if (visits > ELEMENTS_MAX || !sound) return null;
  return video ? 'video/mp4' : 'audio/mp4';
}

// --- WebM -------------------------------------------------------------------------

const EBML_DOC_TYPE = 0x4282;
const SEGMENT = 0x18538067;
const TRACKS = 0x1654ae6b;
const CLUSTER = 0x1f43b675;
const TRACK_ENTRY = 0xae;
const TRACK_TYPE = 0x83;
const CODEC_ID = 0x86;
const TRACK_VIDEO = 1;
const TRACK_AUDIO = 2;

/** An EBML element: its ID, where its body starts, and its end (null: unknown size). */
type Element = { id: number; body: number; end: number | null };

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

/** Longest string element read: DocType and CodecID are a few bytes. */
const TEXT_MAX = 64;

/**
 * The text of a string element, trailing NUL padding dropped; '' (which
 * matches nothing) when longer than TEXT_MAX.
 */
function text(b: Uint8Array, el: Element & { end: number }): string {
  let end = el.end;
  while (end > el.body && b[end - 1] === 0) end--;
  if (end - el.body > TEXT_MAX) return '';
  return String.fromCharCode(...b.subarray(el.body, end));
}

/**
 * A WebM (DocType `webm`, not `matroska`) whose Segment reaches its Tracks
 * before any Cluster, the first sound track there being Opus; `video/webm`
 * when a video track exists.
 */
function webm(b: Uint8Array): DiaryAudioType | null {
  let visits = 0;
  /** The next element in [at, to), known size and wholly inside; null otherwise. */
  const whole = (at: number, to: number): (Element & { end: number }) | null => {
    if (++visits > ELEMENTS_MAX) return null;
    const el = element(b, at, to);
    return el && el.end !== null && el.end <= to ? { ...el, end: el.end } : null;
  };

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
  let tracks: (Element & { end: number }) | null = null;
  for (let at = segment.body; at < segmentEnd && !tracks;) {
    if (++visits > ELEMENTS_MAX) return null;
    const el = element(b, at, segmentEnd);
    if (!el || el.id === CLUSTER || el.end === null || el.end > segmentEnd) return null;
    if (el.id === TRACKS) tracks = { ...el, end: el.end };
    at = el.end;
  }
  if (!tracks) return null;

  let video = false;
  let firstSound: string | null = null;
  for (let at = tracks.body; at < tracks.end;) {
    const entry = whole(at, tracks.end);
    if (!entry) return null;
    at = entry.end;
    if (entry.id !== TRACK_ENTRY) continue;
    let type = 0;
    let codec = '';
    for (let p = entry.body; p < entry.end;) {
      const el = whole(p, entry.end);
      if (!el) return null;
      p = el.end;
      if (el.id === CODEC_ID) codec = text(b, el);
      if (el.id === TRACK_TYPE && el.end - el.body <= 8) {
        type = 0;
        for (let i = el.body; i < el.end; i++) type = type * 256 + b[i];
      }
    }
    if (type === TRACK_VIDEO) video = true;
    if (type === TRACK_AUDIO) firstSound ??= codec;
  }
  if (firstSound !== 'A_OPUS') return null;
  return video ? 'video/webm' : 'audio/webm';
}
