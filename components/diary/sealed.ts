// What the diary page's photos, audio and video share: the server answers a
// sealed file (iv ‖ ciphertext) only, opened here with the data key; a file
// is fetched only once its entry comes near the screen; and one player on
// the page plays at a time.

import { type RefObject, useEffect, useState } from 'react';
import { openBytes, videoAad } from '@/lib/diary/crypto.mjs';

/** A sealed file's kind: the route segment of `/api/diary/<kind>/<id>`. */
export type SealedKind = 'photos' | 'audio' | 'video';

/** Video parts read at once while a whole video is opened. */
const PARTS_IN_FLIGHT = 4;

/**
 * A sealed file's plain bytes, or 'ended' when the session is gone. Throws
 * when the server answers anything else (404, a 503 while storage is down),
 * the bytes do not open under `aad`, or `signal` aborts.
 */
export async function readSealedBytes(
  key: CryptoKey,
  kind: SealedKind,
  id: string,
  aad: string,
  signal?: AbortSignal
): Promise<Uint8Array<ArrayBuffer> | 'ended'> {
  const res = await fetch(`/api/diary/${kind}/${encodeURIComponent(id)}`, { signal });
  if (res.status === 401) return 'ended';
  if (!res.ok) throw new Error(String(res.status));
  return openBytes(key, new Uint8Array(await res.arrayBuffer()), aad);
}

/** readSealedBytes as a Blob of `type`. */
export async function readSealed(
  key: CryptoKey,
  kind: SealedKind,
  id: string,
  aad: string,
  type: string,
  signal?: AbortSignal
): Promise<Blob | 'ended'> {
  const bytes = await readSealedBytes(key, kind, id, aad, signal);
  return bytes === 'ended' ? 'ended' : new Blob([bytes], { type });
}

/**
 * A video's sealed parts (ids in order), read at most 4 at once and joined in
 * order into one Blob of `type`, or 'ended' when the session is gone.
 * `onProgress` hears each part as it opens. Throws on any other failure, as
 * readSealedBytes does, and with an AbortError once `signal` aborts. Once one
 * part ends or fails the others are stopped, and it settles only after every
 * read has: no part is asked for after it settles or after `signal` aborts.
 */
export async function readSealedParts(
  key: CryptoKey,
  ids: string[],
  type: string,
  onProgress: (done: number, total: number) => void,
  signal?: AbortSignal
): Promise<Blob | 'ended'> {
  signal?.throwIfAborted();
  const stop = new AbortController();
  const abort = () => stop.abort(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let next = 0;
  let done = 0;
  let ended = false;
  /** The first part's failure: the others then fail with the abort it caused. */
  let failure = null as { err: unknown } | null;
  const reader = async () => {
    while (next < ids.length) {
      stop.signal.throwIfAborted();
      const i = next++;
      const bytes = await readSealedBytes(
        key,
        'video',
        ids[i],
        videoAad(ids[i]),
        stop.signal
      );
      if (bytes === 'ended') {
        ended = true;
        stop.abort();
        return;
      }
      parts[i] = bytes;
      onProgress(++done, ids.length);
    }
  };
  try {
    const readers = Array.from({ length: Math.min(PARTS_IN_FLIGHT, ids.length) }, () =>
      reader().catch((err: unknown) => {
        failure ??= { err };
        stop.abort();
      })
    );
    await Promise.all(readers);
    if (ended) return 'ended';
    signal?.throwIfAborted();
    if (failure) throw failure.err;
    return new Blob(parts, { type });
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}

/** The one audio or video element playing on the page: starting another pauses it. */
let nowPlaying: HTMLMediaElement | null = null;

/** `el` started playing: whatever played before stops. */
export function claimPlayback(el: HTMLMediaElement): void {
  if (nowPlaying && nowPlaying !== el) nowPlaying.pause();
  nowPlaying = el;
}

/** `el` paused or left the page. */
export function releasePlayback(el: HTMLMediaElement): void {
  if (nowPlaying === el) nowPlaying = null;
}

/** True once `ref`'s element has come within 600 px of the screen; it stays true. */
export function useNear(ref: RefObject<HTMLElement | null>): boolean {
  const [near, setNear] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const watch = new IntersectionObserver(
      (seen) => {
        if (!seen.some((s) => s.isIntersecting)) return;
        setNear(true);
        watch.disconnect();
      },
      { rootMargin: '600px 0px' }
    );
    watch.observe(el);
    return () => watch.disconnect();
  }, [ref]);
  return near;
}
