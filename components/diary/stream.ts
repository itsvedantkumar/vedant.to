// The diary's stream player: a recorded video (fragmented MP4, cut into
// sealed parts) plays from its first part instead of after its last, and a
// seek reads the part that holds that moment instead of every part before it.
// The parts go into Media Source Extensions as they open: WebKit's
// ManagedMediaSource where it exists (iPhone), else MediaSource. Parts are
// consecutive slices of one file cut at any byte; nothing here assumes their
// size. The page decides with canStream() and falls back to a Blob of the
// whole file (components/diary/video.tsx) when this cannot play it.

import { fragmentStart, fragmentTime, readInit } from '@/lib/diary/fmp4';
import type { DiaryVideoType } from '@/lib/diary/schema';

/** Buffered ranges closer than this play as one; so does a gap this short ahead of the playhead. */
const JOIN = 0.3;
/** Seconds past the playhead the player keeps buffered. */
const AHEAD = 30;
/** Opened parts held in memory (the most recent ones). */
const KEEP = 3;
/** Waits before a part's second and third try. */
const RETRY_MS = [1000, 3000];
/** Jumps to the same part for the same moment before that part counts as failed. */
const JUMP_TRIES = 3;
/** A seek still pending this long after its moment was appended is started again. */
const KICK_MS = 250;

type Source = typeof MediaSource;
/** WebKit's MediaSource that the browser may pause (`streaming` false) to save power. */
type Managed = MediaSource & { streaming?: boolean };

function mediaSource(): Source | undefined {
  const w = window as Window & { ManagedMediaSource?: Source; MediaSource?: Source };
  return w.ManagedMediaSource ?? w.MediaSource;
}

/** True when a recording of type `t` can play through the stream player here. */
export function canStream(t: DiaryVideoType): boolean {
  return t === 'video/mp4' && mediaSource() !== undefined;
}

/**
 * The first time in `[from, to)` that no range holds, ranges and the stretch
 * before the first one closer than JOIN counting as joined; null when it is
 * all buffered. `ranges` are sorted and disjoint, as TimeRanges are.
 */
export function uncovered(
  ranges: [number, number][],
  from: number,
  to: number
): number | null {
  let t = from;
  for (const [start, end] of ranges) {
    if (end <= t) continue;
    if (start - t >= JOIN) break;
    t = end;
  }
  return t < to ? t : null;
}

/** The part that probably holds second `t` of a `seconds`-long file in `parts` parts. */
export function guessPart(t: number, seconds: number, parts: number): number {
  return seconds > 0 ? Math.min(parts - 1, Math.floor((t / seconds) * parts)) : 0;
}

function ranges(b: TimeRanges): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i < b.length; i++) out.push([b.start(i), b.end(i)]);
  return out;
}

export type StreamOptions = {
  parts: number;
  /** The recording's length from its entry; 0 when unknown. */
  seconds: number;
  /** Part `i`'s plain bytes, or 'ended' when the session is gone; throws on failure. */
  read(i: number, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer> | 'ended'>;
  onFirstFrame(): void;
  onEnded(): void;
  /** 'unsupported': this file cannot stream here (play it as a Blob); 'failed': a part could not be read. */
  onFailed(why: 'unsupported' | 'failed'): void;
};

/**
 * Plays a recording in `el` from its parts. Attaches the source synchronously
 * so the caller can call `el.play()` in the same tap. After onEnded or
 * onFailed the stream is already closed; close() stops it at any time
 * (idempotent): no part is read after it.
 */
export function openStream(el: HTMLVideoElement, o: StreamOptions): { close(): void } {
  const Source = mediaSource()!;
  const ms: Managed = new Source();
  el.disableRemotePlayback = true;
  const url = URL.createObjectURL(ms);
  el.src = url;

  const stop = new AbortController();
  const { signal } = stop;
  const listeners: [EventTarget, string, () => void][] = [];
  let closed = false;
  let sb: SourceBuffer | null = null;
  let shown = false;
  /** A part failed for good while frames still played: the next stall ends the stream. */
  let broken = false;
  let video = 0;
  let timescale = 1;
  /** The first fragment's decode time: the file plays from 0 (WebKit starts at its uptime). */
  let base = 0;
  /** Per part, once read: offset of its first whole fragment (-1 none) and that fragment's time. */
  const off: number[] = [];
  const start: number[] = [];
  const kept = new Map<number, Uint8Array<ArrayBuffer>>();
  const reading = new Map<number, Promise<Uint8Array<ArrayBuffer> | 'ended'>>();
  /** The part after the last one appended: appending it whole continues the byte stream. */
  let cursor = 0;
  /** Time of the latest fragment start appended in the current run. */
  let runFrom = 0;
  /** Where the file ends, once its last part was appended. */
  let fileEnd: number | null = null;
  let jump = { k: -1, t: -1, n: 0 };
  let kick = 0;

  function close() {
    if (closed) return;
    closed = true;
    stop.abort();
    clearTimeout(kick);
    for (const [target, type, fn] of listeners) target.removeEventListener(type, fn);
    el.pause();
    el.removeAttribute('src');
    el.load();
    URL.revokeObjectURL(url);
    kept.clear();
    reading.clear();
  }

  function fail(why: 'unsupported' | 'failed') {
    if (closed) return;
    close();
    o.onFailed(why);
  }

  function ended() {
    if (closed) return;
    close();
    o.onEnded();
  }

  /** A part could not be read: fail now unless frames are still playing, then at the next stall. */
  function partFailed() {
    if (closed) return;
    if (!shown || el.readyState < el.HAVE_FUTURE_DATA) fail('failed');
    else broken = true;
  }

  function on(target: EventTarget, type: string, fn: () => void) {
    target.addEventListener(type, fn);
    listeners.push([target, type, fn]);
  }

  function sleep(ms: number): Promise<void> {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true }
    );
    return promise;
  }

  async function readTries(i: number): Promise<Uint8Array<ArrayBuffer> | 'ended'> {
    for (let n = 0; ; n++) {
      signal.throwIfAborted();
      try {
        return await o.read(i, signal);
      } catch (err) {
        if (signal.aborted || n === RETRY_MS.length) throw err;
        await sleep(RETRY_MS[n]);
      }
    }
  }

  /** Where part `i`'s first whole fragment starts, and when. Part 0 starts the file. */
  function learn(i: number, bytes: Uint8Array) {
    const at = i === 0 ? 0 : fragmentStart(bytes);
    const time = i === 0 || at < 0 ? null : fragmentTime(bytes, at, video, timescale);
    off[i] = i === 0 ? 0 : time === null ? -1 : at;
    start[i] = i === 0 ? 0 : time === null ? NaN : time - base;
  }

  /** Part `i`'s bytes: kept, already being read, or read now. A part that failed stays failed. */
  function get(i: number): Promise<Uint8Array<ArrayBuffer> | 'ended'> {
    const have = kept.get(i);
    if (have) {
      kept.delete(i);
      kept.set(i, have);
      return Promise.resolve(have);
    }
    const pending = reading.get(i);
    if (pending) return pending;
    const read = readTries(i).then((bytes) => {
      reading.delete(i);
      if (bytes === 'ended') ended();
      else if (!closed) {
        learn(i, bytes);
        kept.set(i, bytes);
        for (const old of kept.keys()) if (kept.size > KEEP) kept.delete(old);
      }
      return bytes;
    });
    read.catch(() => {});
    reading.set(i, read);
    return read;
  }

  /** Settles when `buffer`'s pending append or remove does; rejects when it errs. */
  function updated(buffer: SourceBuffer): Promise<void> {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const settle = (err: boolean) => () => {
      buffer.removeEventListener('updateend', done);
      buffer.removeEventListener('error', bad);
      if (err) reject(new Error('append failed'));
      else resolve();
    };
    const done = settle(false);
    const bad = settle(true);
    buffer.addEventListener('updateend', done);
    buffer.addEventListener('error', bad);
    return promise;
  }

  /**
   * Appends `data`; `fresh` starts a new run (parser reset, so the bytes must
   * begin with a moof). Full buffer: drop what lies over 10 s behind the
   * playhead and try once more; still full → false (the next timeupdate retries).
   */
  async function append(
    buffer: SourceBuffer,
    data: Uint8Array<ArrayBuffer>,
    fresh: boolean
  ) {
    for (let n = 0; ; n++) {
      if (fresh) {
        if (ms.readyState === 'open') buffer.abort();
        buffer.timestampOffset = -base;
      }
      try {
        buffer.appendBuffer(data);
      } catch (err) {
        if (!(err instanceof DOMException && err.name === 'QuotaExceededError'))
          throw err;
        const behind = Math.max(0, el.currentTime - 10);
        if (n === 1 || behind === 0) return false;
        buffer.remove(0, behind);
        await updated(buffer);
        continue;
      }
      await updated(buffer);
      return true;
    }
  }

  function appended(buffer: SourceBuffer, k: number) {
    cursor = k + 1;
    // WebKit leaves a seek pending for good when it interrupted another seek
    // before its data came: seek again once the moment is buffered.
    clearTimeout(kick);
    kick = window.setTimeout(() => {
      if (closed || !el.seeking) return;
      const now = el.currentTime;
      const r = ranges(buffer.buffered);
      if (r.some(([s, e]) => s <= now && now < e)) el.currentTime = now;
      else stepOver(r);
    }, KICK_MS);
    if (off[k] >= 0) runFrom = start[k];
    if (k !== o.parts - 1) return;
    if (ms.readyState === 'open') ms.endOfStream();
    const b = buffer.buffered;
    if (b.length) fileEnd = b.end(b.length - 1);
  }

  /** One step of the loader: reads and appends the part for the first moment not buffered. True when it appended. */
  async function turn(buffer: SourceBuffer): Promise<boolean> {
    if (broken || ms.streaming === false) return false;
    const now = el.currentTime;
    const to = fileEnd === null ? now + AHEAD : Math.min(now + AHEAD, fileEnd);
    const t = uncovered(ranges(buffer.buffered), now, to);
    if (t === null) return false;
    const g = guessPart(t, o.seconds, o.parts);
    // Where a buffered range ends, a fragment that starts within JOIN after t
    // fills it: buffered ends where the shorter track ends (audio stops up to
    // a frame before the video's next fragment). The playhead itself must be
    // covered exactly: a seek into a gap before a range never completes.
    const fills = t === now ? t : t + JOIN;
    let k: number;
    let floor: number;
    if (cursor < o.parts && fills >= runFrom) {
      // At or after the open run: keep going, or jump ahead when the moment is further.
      k = g <= cursor + 1 ? cursor : g;
      floor = cursor;
    } else {
      // Before the open run, or the run already reached the end.
      floor = 0;
      for (let i = 0; i < o.parts; i++) if (off[i] >= 0 && start[i] <= fills) floor = i;
      k = Math.max(floor, g);
    }
    let bytes = await get(k);
    while (
      bytes !== 'ended' &&
      !closed &&
      (off[k] === -1 || start[k] > fills) &&
      k > floor
    )
      bytes = await get(--k);
    if (bytes === 'ended' || closed) return false;
    const fresh = k !== cursor;
    if (fresh) {
      jump = jump.k === k && jump.t === t ? { k, t, n: jump.n + 1 } : { k, t, n: 1 };
      if (jump.n > JUMP_TRIES) throw new Error(`part ${k} does not cover ${t}`);
    }
    if (k + 1 < o.parts) void get(k + 1);
    if (!(await append(buffer, fresh ? bytes.subarray(off[k]) : bytes, fresh)))
      return false;
    if (closed) return false;
    appended(buffer, k);
    return true;
  }

  let running = false;
  let again = false;
  function wake() {
    if (closed || !sb) return;
    again = true;
    if (running) return;
    running = true;
    const buffer = sb;
    void (async () => {
      try {
        while (again && !closed) {
          again = false;
          if (await turn(buffer)) again = true;
        }
      } catch {
        partFailed();
      } finally {
        running = false;
      }
    })();
  }

  on(el, 'loadeddata', () => {
    if (shown) return;
    shown = true;
    o.onFirstFrame();
  });
  on(el, 'timeupdate', wake);
  on(el, 'seeking', wake);
  /** A playhead stalled just short of the next range steps over the gap. */
  function stepOver(r: [number, number][]) {
    const now = el.currentTime;
    const next = r.find(([s]) => s > now && s - now < JOIN);
    if (next && !r.some(([s, e]) => s <= now && now < e)) el.currentTime = next[0];
  }

  on(el, 'waiting', () => {
    if (broken) return fail('failed');
    if (sb) stepOver(ranges(sb.buffered));
    wake();
  });
  on(el, 'error', () => fail('failed'));
  on(ms, 'startstreaming', wake);

  const opened = Promise.withResolvers<void>();
  ms.addEventListener('sourceopen', () => opened.resolve(), { once: true });
  void (async () => {
    try {
      const part0 = await get(0);
      if (part0 === 'ended' || closed) return;
      const init = readInit(part0);
      if (!init || !Source.isTypeSupported(init.mime)) return fail('unsupported');
      ({ video, timescale } = init);
      if (ms.readyState !== 'open') await opened.promise;
      if (closed) return;
      const buffer = ms.addSourceBuffer(init.mime);
      buffer.mode = 'segments';
      const first = fragmentStart(part0);
      base = (first < 0 ? null : fragmentTime(part0, first, video, timescale)) ?? 0;
      buffer.timestampOffset = -base;
      if (o.seconds > 0) ms.duration = o.seconds;
      if (!(await append(buffer, part0, false)) || closed) return;
      appended(buffer, 0);
      // The first range may start a little after 0 (in WebKit's takes about
      // 20 ms in, at the first whole sound frame); both engines play across
      // that gap by themselves. No seek to it here: a seek before the first
      // frame shows, while the tap's play() is pending, leaves WebKit
      // "playing" with its clock stopped for good, about one start in three.
      sb = buffer;
      wake();
    } catch {
      fail('failed');
    }
  })();

  return { close };
}
