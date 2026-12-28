'use client';

// An entry's video in the timeline: its first frame with a play button, and
// a tap plays it in place. The server answers ciphertext only; the first
// frame is a sealed JPEG fetched once the entry comes near the screen, and
// the video's sealed parts are fetched and opened only on play. A recorded
// MP4 streams (components/diary/stream.ts): it plays from its first part and
// a seek reads only the part it lands in. Anything else (WebM, an agent's
// plain MP4, a browser without Media Source Extensions) is joined whole and
// played from a blob: URL. One video is open at a time; opening another or
// leaving the page (lock, idle lock, delete, another view) stops it, stops
// fetching its parts, takes its source away and revokes every blob: URL. A
// session ended elsewhere stops it too: the server is asked on the tap and
// every 30 s while it plays, since its read links outlive the session.

import { useCallback, useEffect, useRef, useState } from 'react';
import { clock } from '@/components/diary/clock';
import {
  claimPlayback,
  readSealed,
  readSealedParts,
  readVideoPart,
  releasePlayback,
  useNear,
  warmLinks,
} from '@/components/diary/sealed';
import { canStream, openStream } from '@/components/diary/stream';
import { INLINE_ACTION } from '@/components/diary/timeline';
import { photoAad } from '@/lib/diary/crypto.mjs';
import { DIARY_VIDEO_EXT, type DiaryVideoRef } from '@/lib/diary/schema';
import { sessionEnded } from '@/lib/diary/unlock';
import { FOCUS_RING } from '@/lib/styles';

type Play =
  | { kind: 'idle' }
  | { kind: 'opening'; how: 'stream' }
  | { kind: 'opening'; how: 'blob'; done: number; total: number }
  | { kind: 'ready'; how: 'stream' }
  | { kind: 'ready'; how: 'blob'; url: string }
  /** Opened, but this browser cannot play it: saved instead. */
  | { kind: 'download'; url: string }
  | { kind: 'failed' };

/** The stream playing in a tile, and the element it plays in. */
type Streaming = { el: HTMLVideoElement; close(): void };

/** Returns the open video on the page to its first frame; null when none is open. */
let closeOpened: (() => void) | null = null;

/** The video whose `close` this is opens: the one open before it closes. */
function openOnly(close: () => void): void {
  if (closeOpened && closeOpened !== close) closeOpened();
  closeOpened = close;
}

const FILL = 'absolute inset-0 h-full w-full';

/** How often a playing video asks whether the session still holds. */
const SESSION_CHECK_MS = 30_000;

export function EntryVideo({
  dataKey,
  video,
  label,
  onExpired,
}: {
  dataKey: CryptoKey;
  video: DiaryVideoRef;
  /** The entry's time, for names: "play video, 7:42 pm entry". */
  label: string;
  onExpired: () => void;
}) {
  const group = useRef<HTMLDivElement>(null);
  const media = useRef<HTMLVideoElement>(null);
  const near = useNear(group);
  const [poster, setPoster] = useState<string | null>(null);
  const [play, setPlay] = useState<Play>({ kind: 'idle' });
  /** The element is playing (between its play and pause events). */
  const [moving, setMoving] = useState(false);
  /** Bumped when an opening is abandoned (closed, unmounted), so its result is dropped. */
  const runs = useRef(0);
  /** Stops the parts still to fetch of the whole-file opening in progress. */
  const opening = useRef<AbortController | null>(null);
  /** The stream in progress, opening or playing. */
  const streaming = useRef<Streaming | null>(null);
  /** A WebM recorded live says its length is Infinity until it is sought to the end once. */
  const measuring = useRef(false);

  /** Stops whatever is opening or playing: no part is fetched after it. */
  const stopAll = useCallback(() => {
    runs.current++;
    opening.current?.abort();
    opening.current = null;
    const s = streaming.current;
    streaming.current = null;
    if (s) {
      s.close();
      releasePlayback(s.el);
    }
  }, []);

  const close = useCallback(() => {
    stopAll();
    setPlay({ kind: 'idle' });
  }, [stopAll]);

  useEffect(
    () => () => {
      stopAll();
      if (closeOpened === close) closeOpened = null;
    },
    [stopAll, close]
  );

  // Near the screen: the read links of its parts and first frame are asked
  // for now, so a tap goes straight to storage.
  useEffect(() => {
    if (near) warmLinks(video.poster ? [...video.parts, video.poster.id] : video.parts);
  }, [near, video]);

  // A session ended elsewhere (a passkey removed) stops a playing video
  // within 30 s, not when its read links run out 5 minutes on.
  const checking = moving && (play.kind === 'opening' || play.kind === 'ready');
  useEffect(() => {
    if (!checking) return;
    let live = true;
    const timer = window.setInterval(() => {
      void sessionEnded().then((ended) => {
        if (ended && live) onExpired();
      });
    }, SESSION_CHECK_MS);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [checking, onExpired]);

  const posterRef = video.poster;
  useEffect(() => {
    if (!near || !posterRef) return;
    let live = true;
    let url: string | null = null;
    const stop = new AbortController();
    readSealed(
      dataKey,
      'photos',
      posterRef.id,
      photoAad(posterRef.id),
      posterRef.t,
      stop.signal
    ).then(
      (blob) => {
        if (!live) return;
        if (blob === 'ended') return onExpired();
        url = URL.createObjectURL(blob);
        setPoster(url);
      },
      // No first frame: the plain tile stands in for it.
      () => {}
    );
    return () => {
      live = false;
      stop.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [near, dataKey, posterRef, onExpired]);

  const url =
    (play.kind === 'ready' && play.how === 'blob') || play.kind === 'download'
      ? play.url
      : null;
  useEffect(() => {
    if (!url) return;
    return () => URL.revokeObjectURL(url);
  }, [url]);

  // The whole file's source is set here, not as a prop, so that taking it
  // away when the player leaves is undone if React mounts the same element again.
  const readyUrl = play.kind === 'ready' && play.how === 'blob' ? play.url : null;
  useEffect(() => {
    const el = media.current;
    if (!el || !readyUrl) return;
    el.src = readyUrl;
    return () => {
      releasePlayback(el);
      el.pause();
      el.removeAttribute('src');
      el.load();
    };
  }, [readyUrl]);

  /**
   * The tap: a recorded MP4 starts streaming into the element and play() is
   * called in the same tap (an iPhone plays only from a gesture); anything
   * else is opened whole.
   */
  function start() {
    openOnly(close);
    stopAll();
    const run = runs.current;
    const live = () => run === runs.current;
    void sessionEnded().then((ended) => {
      if (ended && live()) onExpired();
    });
    const el = media.current;
    if (!el || !canStream(video.t)) return void openWhole(run);
    setPlay({ kind: 'opening', how: 'stream' });
    const settled = () => {
      if (streaming.current?.el === el) streaming.current = null;
    };
    const stream = openStream(el, {
      parts: video.parts.length,
      seconds: video.ms / 1000,
      read: (i, signal) => readVideoPart(dataKey, video.parts, i, signal),
      onFirstFrame: () => {
        if (live()) setPlay({ kind: 'ready', how: 'stream' });
      },
      onEnded: () => {
        if (!live()) return;
        settled();
        onExpired();
      },
      onUnsupported: (opened) => {
        if (!live()) return;
        settled();
        const blobs = new Map<number, Blob>();
        for (const [i, bytes] of opened) blobs.set(i, new Blob([bytes]));
        void openWhole(run, blobs);
      },
      onFailed: () => {
        if (!live()) return;
        settled();
        setPlay({ kind: 'failed' });
      },
    });
    streaming.current = { el, close: stream.close };
    el.play().catch(() => {});
  }

  /** Fetches every part not in `opened`, joins them and plays the whole file from a blob: URL. */
  async function openWhole(run: number, opened?: ReadonlyMap<number, Blob>) {
    const stop = new AbortController();
    opening.current = stop;
    const total = video.parts.length;
    setPlay({ kind: 'opening', how: 'blob', done: opened?.size ?? 0, total });
    try {
      const blob = await readSealedParts(
        dataKey,
        video.parts,
        video.t,
        (done, total) => {
          if (run === runs.current)
            setPlay({ kind: 'opening', how: 'blob', done, total });
        },
        stop.signal,
        opened
      );
      if (run !== runs.current) return;
      if (blob === 'ended') return onExpired();
      measuring.current = false;
      setPlay({ kind: 'ready', how: 'blob', url: URL.createObjectURL(blob) });
    } catch {
      if (run === runs.current) setPlay({ kind: 'failed' });
    } finally {
      if (opening.current === stop) opening.current = null;
    }
  }

  const name = `video, ${label} entry`;
  const ratio = video.w > 0 && video.h > 0 ? video.w / video.h : 16 / 9;
  const tall = video.w > 0 && video.h > video.w;
  const percent =
    play.kind === 'opening' && play.how === 'blob' && play.total > 0
      ? Math.round((play.done / play.total) * 100)
      : 0;
  const shown = play.kind === 'ready';

  return (
    <div
      ref={group}
      role="group"
      aria-label={name}
      className={`mt-3 first:mt-0 ${tall ? 'max-w-52' : 'max-w-md'}`}
    >
      <div
        className="relative overflow-hidden rounded-lg bg-gray-100 dark:bg-zinc-900"
        style={{ aspectRatio: ratio }}
      >
        {/* Always here, so the tap can attach a stream and call play() at once;
            shown from the first frame on. */}
        <video
          ref={media}
          controls={shown}
          playsInline
          autoPlay
          aria-label={name}
          aria-hidden={!shown}
          className={`${FILL} bg-black object-contain ${shown ? '' : 'pointer-events-none opacity-0'}`}
          onLoadedMetadata={(e) => {
            const el = e.currentTarget;
            if (play.kind !== 'ready' || play.how !== 'blob') return;
            if (Number.isFinite(el.duration)) return;
            measuring.current = true;
            el.currentTime = 1e101;
          }}
          onDurationChange={(e) => {
            const el = e.currentTarget;
            if (!measuring.current || !Number.isFinite(el.duration)) return;
            measuring.current = false;
            el.currentTime = 0;
          }}
          onPlay={(e) => {
            claimPlayback(e.currentTarget);
            setMoving(true);
          }}
          onPause={(e) => {
            releasePlayback(e.currentTarget);
            setMoving(false);
          }}
          // A stream hears its element's errors itself (stream.ts).
          onError={() =>
            setPlay((p) =>
              p.kind === 'ready' && p.how === 'blob'
                ? { kind: 'download', url: p.url }
                : p
            )
          }
        />
        {(play.kind === 'idle' || play.kind === 'opening') && poster && (
          <img src={poster} alt="" className={`${FILL} object-cover`} />
        )}
        {play.kind === 'idle' && (
          <>
            <button
              type="button"
              aria-label={`play ${name}`}
              // FOCUS_RING carries rounded-xs, which would otherwise square the ring off.
              className={`absolute inset-0 m-auto flex size-12 items-center justify-center rounded-full bg-white/90 text-gray-900 shadow-sm hover:bg-white transition-colors ${FOCUS_RING} rounded-full!`}
              onClick={start}
            >
              <svg
                aria-hidden="true"
                width="16"
                height="16"
                viewBox="0 0 16 16"
                fill="currentColor"
              >
                <path d="M5 2.4v11.2a.5.5 0 0 0 .76.43l9-5.6a.5.5 0 0 0 0-.86l-9-5.6A.5.5 0 0 0 5 2.4z" />
              </svg>
            </button>
            {video.ms > 0 && (
              <span className="absolute bottom-2 left-2 rounded-md bg-black/55 px-1.5 text-xs leading-5 text-white tabular-nums">
                {clock(video.ms / 1000)}
              </span>
            )}
          </>
        )}
        {play.kind === 'opening' && play.how === 'stream' && (
          <div
            role="status"
            aria-label={`opening ${name}`}
            className="absolute inset-0 m-auto size-12 rounded-full bg-black/45 shadow-sm"
          >
            <span
              aria-hidden="true"
              className="absolute inset-1.5 rounded-full border-[3px] border-white/30 border-t-white motion-safe:animate-spin"
            />
          </div>
        )}
        {play.kind === 'opening' && play.how === 'blob' && (
          <div
            role="status"
            aria-label={`opening ${name}, ${percent}%`}
            className="absolute inset-0 flex items-center justify-center bg-zinc-950/55"
          >
            <span
              aria-hidden="true"
              className="text-sm font-medium text-white tabular-nums"
            >
              opening… {percent}%
            </span>
            <span
              aria-hidden="true"
              className="absolute inset-x-3 bottom-3 h-1 overflow-hidden rounded-full bg-white/25"
            >
              <span
                className="block h-full rounded-full bg-white"
                style={{ width: `${percent}%` }}
              />
            </span>
          </div>
        )}
        {play.kind === 'download' && (
          <p
            className={`${FILL} flex items-center justify-center p-2 text-center text-sm text-gray-500 dark:text-zinc-400`}
          >
            <span>
              can&apos;t play this video here ·{' '}
              <a
                href={play.url}
                download={`video-${video.parts[0]}.${DIARY_VIDEO_EXT[video.t]}`}
                className={`underline-offset-2 hover:text-gray-900 hover:underline dark:hover:text-zinc-100 ${FOCUS_RING}`}
              >
                download
              </a>
            </span>
          </p>
        )}
        {play.kind === 'failed' && (
          <div
            className={`${FILL} flex flex-col items-center justify-center gap-1 p-2 text-center`}
          >
            <p className="text-sm italic leading-snug text-gray-500 dark:text-zinc-400">
              (couldn&apos;t open this video)
            </p>
            <button
              type="button"
              className={`${INLINE_ACTION} -my-3 py-3`}
              onClick={start}
            >
              try again
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
