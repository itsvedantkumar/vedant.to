// The page's side of a recording (components/diary/recorder.tsx): what to ask
// MediaRecorder for, and how a finished take reaches the server. The file is
// cut into parts that each seal to exactly 4 MiB (Vercel takes 4.5 MB a
// request); each part is sealed here under its own id and stored as an
// ordinary file in the photo store, written straight to storage through a
// signed slot (or through the server when storage will not take it), then
// the sealed entry lists the parts in order and claims them. The server never
// sees a plain byte. No next/server or lib/validation.ts imports: this runs
// in the browser.

import {
  DIARY_PROOF_HEADER,
  entryAad,
  newEntryId,
  photoAad,
  seal,
  sealBytes,
  videoAad,
} from '@/lib/diary/crypto.mjs';
import { isoIn } from '@/lib/diary/day';
import { type DiaryVideoRef, type DiaryVideoType } from '@/lib/diary/schema';

/** Parts the page saves at most (5 minutes of H.264 1080p is about 55); an entry may list up to DIARY_VIDEO_PARTS_MAX. */
export const RECORD_PARTS_MAX = 80;

/** Plain bytes per part: sealed (12-byte iv, 16-byte tag) it is 4 MiB exactly. */
export const VIDEO_PART_PLAIN = 4 * 1024 * 1024 - 28;

export const AUDIO_BITS = 128_000;

export type RecorderType = {
  /** What MediaRecorder is asked for. */
  mime: string;
  t: DiaryVideoType;
  /** What the same browser must be able to play back (canPlayType). */
  plays: string;
  /** Video bits per second for at least 1 800 000 pixels, at least 800 000, fewer. */
  bits: readonly [number, number, number];
  /** The largest frame, in pixels, the codec string's level holds. */
  maxPixels: number;
};

/**
 * What the page records, in order of preference. HEVC + AAC in MP4 gives the
 * best picture per byte where the browser both records and plays it; H.264
 * High + AAC plays in Chrome and WebKit alike; WebM (VP8 + Opus) where MP4
 * cannot be recorded. Bare `video/mp4` in Chrome makes Opus-in-MP4: never ask
 * for it. The level must hold the camera's frame: WebKit takes it from the
 * string and records nothing, with no error, when the frame is larger (H.264
 * level 3.0 stops at 720 × 576). Both MP4 strings name level 4.0, which holds
 * 1080p: H.264 Table A-1 MaxFS 8 192 macroblocks of 16 × 16, H.265 Table A.8
 * MaxLumaPs 2 228 224.
 */
export const RECORDER_TYPES: readonly RecorderType[] = [
  {
    mime: 'video/mp4;codecs=hvc1.1.6.L120.B0,mp4a.40.2',
    t: 'video/mp4',
    plays: 'video/mp4; codecs="hvc1.1.6.L120.B0"',
    bits: [4_000_000, 2_500_000, 1_500_000],
    maxPixels: 2_228_224,
  },
  {
    mime: 'video/mp4;codecs=avc1.640028,mp4a.40.2',
    t: 'video/mp4',
    plays: 'video/mp4; codecs="avc1.640028"',
    bits: [6_000_000, 3_750_000, 2_250_000],
    maxPixels: 8192 * 256,
  },
  {
    mime: 'video/webm;codecs=vp8,opus',
    t: 'video/webm',
    plays: 'video/webm; codecs="vp8"',
    bits: [6_000_000, 3_750_000, 2_250_000],
    maxPixels: Infinity,
  },
];

/**
 * The types this browser can record (`supported`: MediaRecorder.isTypeSupported)
 * and play back (`plays`: canPlayType), whose level holds a frame of `pixels`
 * (0 before a camera is open), in order of preference.
 */
export function recorderTypes(
  supported: (mime: string) => boolean,
  plays: (type: string) => boolean,
  pixels: number
): RecorderType[] {
  return RECORDER_TYPES.filter(
    (r) => r.maxPixels >= pixels && supported(r.mime) && plays(r.plays)
  );
}

/** Video bits per second for a `w` × `h` frame. */
export function videoBits(type: RecorderType, w: number, h: number): number {
  const pixels = w * h;
  return type.bits[pixels >= 1_800_000 ? 0 : pixels >= 800_000 ? 1 : 2];
}

/** How long a recorder may run without handing over a byte before the next type is tried. */
export const EMPTY_RECORDING_MS = 3000;

/** The part of MediaRecorder startRecorder drives. */
export interface RecorderLike extends EventTarget {
  readonly state: RecordingState;
  start(timeslice?: number): void;
  stop(): void;
}

/**
 * Starts recording with the first of `types` that records. A browser may
 * accept a type and then write nothing, with no error (WebKit, for a frame
 * larger than the string's level): a recorder that has handed over no byte
 * EMPTY_RECORDING_MS after its start is stopped, and its late chunks and its
 * stop are dropped (no take), and the next type starts at once. `make` builds
 * the recorder (a throw, or a throwing start(), moves on to the next type).
 * `started` runs for each recorder that starts: the take begins there again.
 * `data` gets each non-empty chunk of the recorder in use and `stopped` its
 * stop; `none` runs when no type is left.
 */
export function startRecorder<R extends RecorderLike>(
  types: readonly RecorderType[],
  make: (type: RecorderType) => R,
  on: {
    started: (rec: R, type: RecorderType) => void;
    data: (chunk: Blob) => void;
    stopped: (type: RecorderType) => void;
    none: () => void;
  }
): void {
  begin(0);
  function begin(from: number) {
    for (let i = from; i < types.length; i++) {
      const type = types[i];
      let rec: R;
      try {
        rec = make(type);
      } catch {
        continue;
      }
      let gave = false;
      let dropped = false;
      const guard = setTimeout(() => {
        // Stopped meanwhile (the stop button, the screen gone): nothing to retry.
        if (gave || rec.state === 'inactive') return;
        dropped = true;
        rec.stop();
        begin(i + 1);
      }, EMPTY_RECORDING_MS);
      rec.addEventListener('dataavailable', (e) => {
        const chunk = (e as BlobEvent).data;
        if (dropped || chunk.size === 0) return;
        gave = true;
        clearTimeout(guard);
        on.data(chunk);
      });
      rec.addEventListener('stop', () => {
        clearTimeout(guard);
        if (!dropped) on.stopped(type);
      });
      try {
        rec.start(1000);
      } catch {
        dropped = true;
        clearTimeout(guard);
        continue;
      }
      on.started(rec, type);
      return;
    }
    on.none();
  }
}

/** What of a take is already on the server, so a retry carries on from there. */
export type Sent = {
  /** Stored parts' ids, in order. */
  parts: string[];
  poster: string | null;
  /** When the first part was stored (unclaimed files are purged after 65 minutes). */
  firstAt: number;
  /** The entry's id once one was posted: a retry posts the same one. */
  entry: string | null;
};

export const unsent = (): Sent => ({ parts: [], poster: null, firstAt: 0, entry: null });

/** A finished recording not yet saved. Held by the page through a lock. */
export type Take = {
  blob: Blob;
  t: DiaryVideoType;
  /** Date.now() when recording started: the entry's time. */
  startedAt: number;
  ms: number;
  w: number;
  h: number;
  /** The first frame as a JPEG, when one could be drawn. */
  poster: { blob: Blob; w: number; h: number } | null;
  sent: Sent;
};

export type SaveFailure = 'ended' | 'full' | 'budget' | 'too-big' | 'failed';

type Result = { ok: true } | { ok: false; why: SaveFailure };

/** Parts sent longer ago than this are sent again rather than risk the purge. */
const STALE_MS = 50 * 60_000;

/** Waits before the second and third attempt of a request that may succeed on its own. */
const RETRY_MS = [1000, 3000];

/** Waits `ms`, or less when `signal` aborts first. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const timer = setTimeout(done, ms);
  signal?.addEventListener('abort', done, { once: true });
  function done() {
    clearTimeout(timer);
    signal?.removeEventListener('abort', done);
    resolve();
  }
  return promise;
}

/**
 * A response's status, its JSON body (null when it has none) and that body's
 * `error` ('' when absent); null when the request never got an answer.
 */
async function ask(
  send: typeof fetch,
  path: string,
  init: RequestInit
): Promise<{ status: number; error: string; body: unknown } | null> {
  let res: Response;
  try {
    res = await send(path, init);
  } catch {
    return null;
  }
  const body: unknown = await res.json().catch(() => null);
  const error =
    !res.ok &&
    body &&
    typeof body === 'object' &&
    'error' in body &&
    typeof body.error === 'string'
      ? body.error
      : '';
  return { status: res.status, error, body };
}

/** A slot's answer (POST /api/diary/files/<id>): the link and the headers to write with. */
function slotOf(body: unknown): { url: string; headers: Record<string, string> } | null {
  if (
    body &&
    typeof body === 'object' &&
    'url' in body &&
    typeof body.url === 'string' &&
    'headers' in body &&
    body.headers &&
    typeof body.headers === 'object'
  )
    return { url: body.url, headers: body.headers as Record<string, string> };
  return null;
}

/** No answer, or the server's own failure: worth asking again. */
const passing = (a: { status: number } | null) => a === null || a.status >= 500;

/** How saveTake talks to the server; tests stand in for each. */
type Wiring = {
  send: typeof fetch;
  pause: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Aborting stops the save after the request in flight; the take stays resumable. */
  signal: AbortSignal | undefined;
};

/** The save running for each take: a second save of the same take waits for it. */
const running = new WeakMap<Take, Promise<Result>>();

/** What an aborted save answers: not saved, and nothing more was sent. */
const ABORTED: Result = { ok: false, why: 'failed' };

/**
 * Saves `take` as an entry at the time recording started. Resumable: parts
 * already stored (`take.sent`, updated as it goes) are not sent again. Each
 * file goes through a slot, its bytes straight to storage; when storage
 * refuses one, or the server has no slots, the rest of the save goes through
 * the server (sendTake's put). A part that gets no answer or a 5xx is tried
 * twice more, each time under a new id and a fresh seal, so nothing stored is
 * ever overwritten. One save of a take runs at a time: a second call waits
 * for the first, answers its success, or carries on from where it stopped.
 * `signal` passes to every request and is checked between steps.
 */
export function saveTake(
  key: CryptoKey,
  proof: string,
  take: Take,
  tz: string,
  onProgress: (done: number, total: number) => void,
  {
    send = fetch,
    pause = sleep,
    signal,
  }: {
    send?: typeof fetch;
    pause?: (ms: number, signal?: AbortSignal) => Promise<void>;
    signal?: AbortSignal;
  } = {}
): Promise<Result> {
  const before = running.get(take);
  const wiring: Wiring = { send, pause, signal };
  const mine = (before ? before.catch(() => null) : Promise.resolve(null)).then((prev) =>
    prev?.ok ? prev : saveOnce(key, proof, take, tz, onProgress, wiring)
  );
  running.set(take, mine);
  const settle = () => {
    if (running.get(take) === mine) running.delete(take);
  };
  mine.then(settle, settle);
  return mine;
}

async function saveOnce(
  key: CryptoKey,
  proof: string,
  take: Take,
  tz: string,
  onProgress: (done: number, total: number) => void,
  wiring: Wiring
): Promise<Result> {
  if (wiring.signal?.aborted) return ABORTED;
  const count = Math.ceil(take.blob.size / VIDEO_PART_PLAIN);
  if (count > RECORD_PARTS_MAX) return { ok: false, why: 'too-big' };
  if (count === 0) return { ok: false, why: 'failed' };
  const sent = take.sent;
  // Once the entry was posted every part is sent, and the entry may already
  // have claimed them; its own answer says whether they expired.
  if (
    sent.entry === null &&
    sent.parts.length > 0 &&
    Date.now() - sent.firstAt > STALE_MS
  )
    Object.assign(sent, unsent());

  const room = await roomLeft(wiring.send, wiring.signal);
  if (wiring.signal?.aborted) return ABORTED;
  if (room === 'ended') return { ok: false, why: 'ended' };
  if (room === null) return { ok: false, why: 'failed' };
  // Parts already stored count in `used` already.
  if (take.blob.size - sent.parts.length * VIDEO_PART_PLAIN > room)
    return { ok: false, why: 'full' };

  const route: Route = { legacy: false };
  const first = await sendTake(key, proof, take, count, tz, onProgress, wiring, route);
  if (first !== 'expired') return first;
  // The server purged parts the entry needed: everything goes up once more.
  Object.assign(sent, unsent());
  const second = await sendTake(key, proof, take, count, tz, onProgress, wiring, route);
  return second === 'expired' ? { ok: false, why: 'failed' } : second;
}

/**
 * How one save sends its files. Each starts through slots, the bytes going
 * straight to storage; `legacy` once storage refused a write or the server
 * has no slots, and from then on every file of the save goes through
 * PUT /api/diary/files/<id>.
 */
type Route = { legacy: boolean };

/** Bytes the diary can still store, 'ended' for a 401, null when unknown. */
async function roomLeft(
  send: typeof fetch,
  signal: AbortSignal | undefined
): Promise<number | 'ended' | null> {
  try {
    const res = await send('/api/diary/room', { signal });
    if (res.status === 401) return 'ended';
    if (!res.ok) return null;
    const room: unknown = await res.json();
    if (
      room &&
      typeof room === 'object' &&
      'used' in room &&
      'max' in room &&
      typeof room.used === 'number' &&
      typeof room.max === 'number'
    )
      return room.max - room.used;
    return null;
  } catch {
    return null;
  }
}

/** Steps after the room check: the parts, the poster, the entry. */
async function sendTake(
  key: CryptoKey,
  proof: string,
  take: Take,
  count: number,
  tz: string,
  onProgress: (done: number, total: number) => void,
  { send, pause, signal }: Wiring,
  route: Route
): Promise<Result | 'expired'> {
  const sent = take.sent;
  const total = count + (take.poster ? 1 : 0) + 1;
  let done = sent.parts.length + (sent.poster ? 1 : 0);

  /**
   * Seals `plain` under a new id and stores it, with the retries; the id, or
   * why not. Through a slot unless the save is on the old route: a slot the
   * server refuses is retried as a refused upload is; storage refusing the
   * write, or not answering, drops the slot and sends the file again at once
   * through the old route, which the rest of the save then keeps.
   */
  async function put(
    plain: Uint8Array<ArrayBuffer>,
    aad: (id: string) => string,
    file: { t: DiaryVideoType | 'image/jpeg'; w?: number; h?: number }
  ): Promise<{ id: string } | SaveFailure | 'aborted'> {
    const query = new URLSearchParams(
      Object.entries(file).map(([name, value]) => [name, String(value)])
    );
    for (let attempt = 0; ; attempt++) {
      if (signal?.aborted) return 'aborted';
      const id = newEntryId();
      const body = await sealBytes(key, plain, aad(id));
      const answer = route.legacy
        ? await ask(send, `/api/diary/files/${id}?${query}`, {
            method: 'PUT',
            headers: {
              'Content-Type': 'application/octet-stream',
              [DIARY_PROOF_HEADER]: proof,
            },
            body,
            signal,
          })
        : await ask(send, `/api/diary/files/${id}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', [DIARY_PROOF_HEADER]: proof },
            body: JSON.stringify({ ...file, b: body.length }),
            signal,
          });
      if (answer && answer.status >= 200 && answer.status < 300) {
        if (route.legacy) return { id };
        if (signal?.aborted) return 'aborted';
        const slot = slotOf(answer.body);
        const written =
          slot &&
          (await send(slot.url, {
            method: 'PUT',
            headers: slot.headers,
            body,
            signal,
          }).then(
            (res) => res.ok,
            () => false
          ));
        if (written) return { id };
        if (signal?.aborted) return 'aborted';
        await ask(send, `/api/diary/files/${id}`, {
          method: 'DELETE',
          headers: { [DIARY_PROOF_HEADER]: proof },
          signal,
        });
        route.legacy = true;
        return put(plain, aad, file);
      }
      if (!route.legacy && (answer?.status === 404 || answer?.status === 405)) {
        route.legacy = true;
        return put(plain, aad, file);
      }
      if (answer?.status === 401) return 'ended';
      if (answer?.status === 409 && answer.error === 'no room') return 'full';
      if (answer?.status === 429) return 'budget';
      if (signal?.aborted) return 'aborted';
      if (!passing(answer) || attempt === RETRY_MS.length) return 'failed';
      await pause(RETRY_MS[attempt], signal);
    }
  }

  for (let i = sent.parts.length; i < count; i++) {
    if (signal?.aborted) return ABORTED;
    const at = i * VIDEO_PART_PLAIN;
    const plain = new Uint8Array(
      await take.blob.slice(at, at + VIDEO_PART_PLAIN).arrayBuffer()
    );
    const stored = await put(plain, videoAad, { t: take.t });
    if (stored === 'aborted') return ABORTED;
    if (typeof stored === 'string') return { ok: false, why: stored };
    if (sent.parts.length === 0) sent.firstAt = Date.now();
    sent.parts.push(stored.id);
    onProgress(++done, total);
  }

  if (signal?.aborted) return ABORTED;
  if (take.poster && sent.poster === null) {
    const plain = new Uint8Array(await take.poster.blob.arrayBuffer());
    const stored = await put(plain, photoAad, {
      t: 'image/jpeg',
      w: take.poster.w,
      h: take.poster.h,
    });
    if (stored === 'aborted') return ABORTED;
    if (stored === 'ended') return { ok: false, why: 'ended' };
    // Any other failure leaves the poster out: the video saves without its first frame.
    if (typeof stored !== 'string') sent.poster = stored.id;
    onProgress(++done, total);
  }

  sent.entry ??= newEntryId();
  const id = sent.entry;
  const video: DiaryVideoRef = {
    t: take.t,
    parts: [...sent.parts],
    ms: Math.min(Math.max(0, Math.round(take.ms)), 86_400_000),
    w: Math.round(take.w),
    h: Math.round(take.h),
    ...(sent.poster &&
      take.poster && {
        poster: {
          id: sent.poster,
          t: 'image/jpeg' as const,
          w: take.poster.w,
          h: take.poster.h,
        },
      }),
  };
  const plain = {
    v: 1,
    text: '',
    at: isoIn(take.startedAt, tz),
    via: 'record',
    video: [video],
  };
  const sealed = await seal(key, JSON.stringify(plain), entryAad(id));
  const body = JSON.stringify({
    id,
    ...sealed,
    a: take.startedAt,
    files: sent.poster ? [...sent.parts, sent.poster] : [...sent.parts],
  });
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) return ABORTED;
    const answer = await ask(send, '/api/diary/entries', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', [DIARY_PROOF_HEADER]: proof },
      body,
      signal,
    });
    // `exists`: the id is this take's own (16 random characters), so an
    // earlier post whose answer was lost landed.
    if (
      (answer && answer.status >= 200 && answer.status < 300) ||
      (answer?.status === 409 && answer.error === 'exists')
    ) {
      onProgress(total, total);
      return { ok: true };
    }
    if (signal?.aborted) return ABORTED;
    if (answer?.status === 401) return { ok: false, why: 'ended' };
    if (answer?.status === 409 && answer.error === 'files expired') return 'expired';
    if (answer?.status === 409 && answer.error === 'diary full')
      return { ok: false, why: 'full' };
    if (!passing(answer) || attempt === RETRY_MS.length)
      return { ok: false, why: 'failed' };
    await pause(RETRY_MS[attempt], signal);
  }
}
