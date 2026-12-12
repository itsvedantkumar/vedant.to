// What the diary page's photos, audio and video share: the server answers a
// sealed file (iv ‖ ciphertext) only, opened here with the data key; a file
// is fetched only once its entry comes near the screen; and one player on
// the page plays at a time.

import { type RefObject, useEffect, useState } from 'react';
import { openBytes } from '@/lib/diary/crypto.mjs';

/**
 * A photo or audio file's plain bytes as a Blob of `type`, or 'ended' when
 * the session is gone. Throws when the server answers anything else (404, a
 * 503 while storage is down), the bytes do not open under `aad`, or `signal`
 * aborts.
 */
export async function readSealed(
  key: CryptoKey,
  path: string,
  aad: string,
  type: string,
  signal?: AbortSignal
): Promise<Blob | 'ended'> {
  const res = await fetch(path, { signal });
  if (res.status === 401) return 'ended';
  if (!res.ok) throw new Error(String(res.status));
  const body = new Uint8Array(await res.arrayBuffer());
  return new Blob([await openBytes(key, body, aad)], { type });
}

/**
 * A video's sealed parts (ids in order) opened one at a time and joined into
 * one Blob of `type`, or 'ended' when the session is gone. `onProgress` hears
 * each part as it opens. Throws on any other failure, as readSealed does, and
 * with an AbortError once `signal` aborts: no part is fetched after that.
 */
export async function readSealedParts(
  key: CryptoKey,
  ids: string[],
  pathOf: (id: string) => string,
  aadOf: (id: string) => string,
  type: string,
  onProgress: (done: number, total: number) => void,
  signal?: AbortSignal
): Promise<Blob | 'ended'> {
  const parts: Blob[] = [];
  for (const id of ids) {
    signal?.throwIfAborted();
    const part = await readSealed(key, pathOf(id), aadOf(id), type, signal);
    if (part === 'ended') return 'ended';
    parts.push(part);
    onProgress(parts.length, ids.length);
  }
  signal?.throwIfAborted();
  return new Blob(parts, { type });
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
