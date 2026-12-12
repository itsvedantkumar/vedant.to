// What the diary page's photos and audio share: the server answers a sealed
// file (iv ‖ ciphertext) only, opened here with the data key; and a file is
// fetched only once its entry comes near the screen.

import { type RefObject, useEffect, useState } from 'react';
import { openBytes } from '@/lib/diary/crypto.mjs';

/**
 * A photo or audio file's plain bytes as a Blob of `type`, or 'ended' when
 * the session is gone. Throws when the server answers anything else (404, a
 * 503 while storage is down) or the bytes do not open under `aad`.
 */
export async function readSealed(
  key: CryptoKey,
  path: string,
  aad: string,
  type: string
): Promise<Blob | 'ended'> {
  const res = await fetch(path);
  if (res.status === 401) return 'ended';
  if (!res.ok) throw new Error(String(res.status));
  const body = new Uint8Array(await res.arrayBuffer());
  return new Blob([await openBytes(key, body, aad)], { type });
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
