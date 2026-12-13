// What the diary page's photos, audio and video share: the server answers a
// sealed file (iv ‖ ciphertext) only, opened here with the data key; a file
// is fetched only once its entry comes near the screen; and one player on
// the page plays at a time. A file is read straight from storage through a
// short-lived read link the server signs (GET /api/diary/files), and through
// its own route (/api/diary/<kind>/<id>) when there is no link or storage
// refuses it.

import { type RefObject, useEffect, useState } from 'react';
import { openBytes, videoAad } from '@/lib/diary/crypto.mjs';

/** A sealed file's kind: the route segment of `/api/diary/<kind>/<id>`. */
export type SealedKind = 'photos' | 'audio' | 'video';

/** Video parts read at once while a whole video is opened. */
const PARTS_IN_FLIGHT = 4;

/** Ids one links request asks for, at most (the route's limit). */
const LINKS_PER_ASK = 100;
/** A link is asked for again this long before it expires, so none is used as it dies. */
const LINK_MARGIN_MS = 30_000;
/**
 * After the links route or storage fails, links are not asked for this long:
 * reads go straight to their routes, not one wasted round trip per file.
 */
const LINKS_REST_MS = 60_000;

type LinkAnswer = string | null | 'ended';

/** Read links by file id, each usable until `until` (the page's clock). */
const links = new Map<string, { url: string; until: number }>();
/** The answer each id waits for: in the next batch or in a request on its way. */
const asking = new Map<string, Promise<LinkAnswer>>();
/** Ids for the next batch, sent once per tick. */
let waiting = new Map<string, (answer: LinkAnswer) => void>();
/** Bumped by forgetLinks, so an answer to a request sent before it is not cached. */
let generation = 0;
/** Until when (the page's clock) no link is asked for or used: see LINKS_REST_MS. */
let restUntil = 0;

/**
 * File `id`'s read link: a cached one while it lasts, else asked for
 * together with every other id asked for in the same tick. null when the
 * server gives none (the file is not live, storage keys are not set, the
 * request failed) or while links rest after a failure; 'ended' when the
 * session is gone.
 */
export function fileLink(id: string): Promise<LinkAnswer> {
  if (restUntil > Date.now()) return Promise.resolve(null);
  const known = links.get(id);
  if (known && known.until > Date.now()) return Promise.resolve(known.url);
  const asked = asking.get(id);
  if (asked) return asked;
  const { promise, resolve } = Promise.withResolvers<LinkAnswer>();
  asking.set(id, promise);
  if (waiting.size === 0) setTimeout(flushLinks, 0);
  waiting.set(id, resolve);
  return promise;
}

function flushLinks(): void {
  const batch = [...waiting];
  waiting = new Map();
  for (let i = 0; i < batch.length; i += LINKS_PER_ASK)
    void askLinks(batch.slice(i, i + LINKS_PER_ASK));
}

async function askLinks(batch: [string, (answer: LinkAnswer) => void][]): Promise<void> {
  const sent = generation;
  let answer: { links: Record<string, unknown>; ttl: number } | 'ended' | null = null;
  try {
    const res = await fetch(`/api/diary/files?ids=${batch.map(([id]) => id).join(',')}`);
    if (res.status === 401) answer = 'ended';
    else if (res.ok) answer = await res.json();
  } catch {
    // No links: every file of the batch is read through its route.
  }
  if (answer === null && sent === generation) restUntil = Date.now() + LINKS_REST_MS;
  const until =
    answer && answer !== 'ended' ? Date.now() + answer.ttl * 1000 - LINK_MARGIN_MS : 0;
  for (const [id, resolve] of batch) {
    if (sent === generation) asking.delete(id);
    if (answer === 'ended') {
      resolve('ended');
      continue;
    }
    const url = answer?.links[id];
    if (typeof url !== 'string') {
      resolve(null);
      continue;
    }
    if (sent === generation) links.set(id, { url, until });
    resolve(url);
  }
}

/** Asks for the read links of `ids` ahead of their reads. */
export function warmLinks(ids: string[]): void {
  for (const id of ids) void fileLink(id);
}

/**
 * Drops every read link (the diary locked): the next read asks for a fresh
 * one, even while links rest. Ids still queued hear null, and answers on
 * their way are not kept.
 */
export function forgetLinks(): void {
  generation++;
  restUntil = 0;
  links.clear();
  asking.clear();
  for (const resolve of waiting.values()) resolve(null);
  waiting = new Map();
}

/** The sealed bytes behind `url`, or null when storage refused or could not be reached. */
async function readDirect(
  url: string,
  signal?: AbortSignal
): Promise<Uint8Array<ArrayBuffer> | null> {
  try {
    // no-store, as the routes answer: ciphertext stays out of the disk cache.
    const res = await fetch(url, { signal, cache: 'no-store' });
    if (res.ok) return new Uint8Array(await res.arrayBuffer());
  } catch (err) {
    if (signal?.aborted) throw err;
  }
  return null;
}

/**
 * A sealed file's plain bytes, or 'ended' when the session is gone. Read
 * from storage through its link; without a link, or when storage refuses it
 * (the link is then forgotten and links rest), from its route. Throws when the route answers
 * anything else (404, a 503 while storage is down), the bytes do not open
 * under `aad`, or `signal` aborts.
 */
export async function readSealedBytes(
  key: CryptoKey,
  kind: SealedKind,
  id: string,
  aad: string,
  signal?: AbortSignal
): Promise<Uint8Array<ArrayBuffer> | 'ended'> {
  const link = await fileLink(id);
  signal?.throwIfAborted();
  if (link === 'ended') return 'ended';
  if (link) {
    const sent = generation;
    const sealed = await readDirect(link, signal);
    if (sealed) return openBytes(key, sealed, aad);
    if (links.get(id)?.url === link) links.delete(id);
    if (sent === generation) restUntil = Date.now() + LINKS_REST_MS;
  }
  const res = await fetch(`/api/diary/${kind}/${encodeURIComponent(id)}`, { signal });
  if (res.status === 401) return 'ended';
  if (!res.ok) throw new Error(String(res.status));
  return openBytes(key, new Uint8Array(await res.arrayBuffer()), aad);
}

/**
 * Part `i` of the video whose parts are `ids`, as readSealedBytes reads it.
 * Without a live link for it (never asked for, or run out while the video
 * waited or played), the links of every part are asked for with it in one
 * request, not one request per part as each is read.
 */
export function readVideoPart(
  key: CryptoKey,
  ids: string[],
  i: number,
  signal?: AbortSignal
): Promise<Uint8Array<ArrayBuffer> | 'ended'> {
  if (!((links.get(ids[i])?.until ?? 0) > Date.now())) warmLinks(ids);
  return readSealedBytes(key, 'video', ids[i], videoAad(ids[i]), signal);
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
 * Parts in `opened` (by index) were read already and are not read again.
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
  signal?: AbortSignal,
  opened?: ReadonlyMap<number, Blob>
): Promise<Blob | 'ended'> {
  signal?.throwIfAborted();
  const stop = new AbortController();
  const abort = () => stop.abort(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  // One Blob per part as it opens, so its bytes can go: the file is never
  // held twice, as bytes and as the joined Blob.
  const parts: Blob[] = [];
  for (const [i, blob] of opened ?? []) parts[i] = blob;
  const todo = ids.flatMap((_, i) => (parts[i] ? [] : [i]));
  let next = 0;
  let done = ids.length - todo.length;
  let ended = false;
  /** The first part's failure: the others then fail with the abort it caused. */
  let failure = null as { err: unknown } | null;
  const reader = async () => {
    while (next < todo.length) {
      stop.signal.throwIfAborted();
      const i = todo[next++];
      const bytes = await readVideoPart(key, ids, i, stop.signal);
      if (bytes === 'ended') {
        ended = true;
        stop.abort();
        return;
      }
      parts[i] = new Blob([bytes]);
      onProgress(++done, ids.length);
    }
  };
  try {
    const readers = Array.from({ length: Math.min(PARTS_IN_FLIGHT, todo.length) }, () =>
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
