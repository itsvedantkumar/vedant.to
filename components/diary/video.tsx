'use client';

// An entry's video in the timeline: its first frame with a play button, and
// a tap plays it in place. The server answers ciphertext only; the first
// frame is a sealed JPEG fetched once the entry comes near the screen, and
// the video's sealed parts are fetched and opened only on play, then joined
// and played from a blob: URL. One video is open at a time; opening another
// or leaving the page (lock, idle lock, delete, another view) stops it,
// stops fetching its parts, takes its source away and revokes every blob: URL.

import { useCallback, useEffect, useRef, useState } from 'react';
import { clock } from '@/components/diary/clock';
import {
  claimPlayback,
  readSealed,
  readSealedParts,
  releasePlayback,
  useNear,
} from '@/components/diary/sealed';
import { INLINE_ACTION } from '@/components/diary/timeline';
import { photoAad, videoAad } from '@/lib/diary/crypto.mjs';
import { DIARY_VIDEO_EXT, type DiaryVideoRef } from '@/lib/diary/schema';
import { FOCUS_RING } from '@/lib/styles';

type Play =
  | { kind: 'idle' }
  | { kind: 'opening'; done: number; total: number }
  | { kind: 'ready'; url: string }
  /** Opened, but this browser cannot play it: saved instead. */
  | { kind: 'download'; url: string }
  | { kind: 'failed' };

/** Returns the open video on the page to its first frame; null when none is open. */
let closeOpened: (() => void) | null = null;

const FILL = 'absolute inset-0 h-full w-full';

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
  /** Bumped when an opening is abandoned (closed, unmounted), so its result is dropped. */
  const runs = useRef(0);
  /** Stops the parts still to fetch of the opening in progress. */
  const opening = useRef<AbortController | null>(null);
  /** A WebM recorded live says its length is Infinity until it is sought to the end once. */
  const measuring = useRef(false);

  const close = useCallback(() => {
    runs.current++;
    opening.current?.abort();
    opening.current = null;
    setPlay({ kind: 'idle' });
  }, []);

  useEffect(
    () => () => {
      runs.current++;
      opening.current?.abort();
      if (closeOpened === close) closeOpened = null;
    },
    [close]
  );

  const posterRef = video.poster;
  useEffect(() => {
    if (!near || !posterRef) return;
    let live = true;
    let url: string | null = null;
    const stop = new AbortController();
    readSealed(
      dataKey,
      `/api/diary/photos/${encodeURIComponent(posterRef.id)}`,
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

  const url = play.kind === 'ready' || play.kind === 'download' ? play.url : null;
  useEffect(() => {
    if (!url) return;
    return () => URL.revokeObjectURL(url);
  }, [url]);

  // The source is set here, not as a prop, so that taking it away when the
  // player leaves is undone if React mounts the same element again.
  const readyUrl = play.kind === 'ready' ? play.url : null;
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

  async function start() {
    if (closeOpened && closeOpened !== close) closeOpened();
    closeOpened = close;
    const run = ++runs.current;
    opening.current?.abort();
    const stop = new AbortController();
    opening.current = stop;
    setPlay({ kind: 'opening', done: 0, total: video.parts.length });
    try {
      const blob = await readSealedParts(
        dataKey,
        video.parts,
        (id) => `/api/diary/video/${encodeURIComponent(id)}`,
        videoAad,
        video.t,
        (done, total) => {
          if (run === runs.current) setPlay({ kind: 'opening', done, total });
        },
        stop.signal
      );
      if (run !== runs.current) return;
      if (blob === 'ended') return onExpired();
      measuring.current = false;
      setPlay({ kind: 'ready', url: URL.createObjectURL(blob) });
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
    play.kind === 'opening' && play.total > 0
      ? Math.round((play.done / play.total) * 100)
      : 0;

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
        {play.kind === 'opening' && (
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
              className="absolute inset-x-0 bottom-0 h-0.5 bg-white/25"
            >
              <span className="block h-full bg-white" style={{ width: `${percent}%` }} />
            </span>
          </div>
        )}
        {play.kind === 'ready' && (
          <video
            ref={media}
            controls
            playsInline
            autoPlay
            aria-label={name}
            className={`${FILL} bg-black object-contain`}
            onLoadedMetadata={(e) => {
              const el = e.currentTarget;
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
            onPlay={(e) => claimPlayback(e.currentTarget)}
            onPause={(e) => releasePlayback(e.currentTarget)}
            onError={() =>
              setPlay((p) => (p.kind === 'ready' ? { kind: 'download', url: p.url } : p))
            }
          />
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
