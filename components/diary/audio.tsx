'use client';

// An entry's audio files (voice notes), between its text and its photos. The
// server answers ciphertext only; each file is opened here with the data key
// and played from a blob: URL (the page's CSP allows media from blob: alone).
// Files load once their entry comes near the screen. When the entry leaves
// the page (lock, idle lock, delete, another view) every player is stopped,
// its source taken away and every blob: URL revoked, so no decrypted audio
// outlives the lock.

import { useEffect, useRef, useState } from 'react';
import { clock, playerTime, sliderTime } from '@/components/diary/clock';
import { readSealed, useNear } from '@/components/diary/sealed';
import { audioAad } from '@/lib/diary/crypto.mjs';
import { DIARY_AUDIO_EXT, type DiaryAudioRef } from '@/lib/diary/schema';
import { FOCUS_RING } from '@/lib/styles';

type Row =
  | { kind: 'loading' }
  | { kind: 'ready'; url: string }
  /** Opened, but this browser cannot play it (Ogg Opus before iOS 18.4): saved instead. */
  | { kind: 'download'; url: string }
  | { kind: 'failed' };

/** The one file playing on the page: starting another pauses it. */
let nowPlaying: HTMLAudioElement | null = null;

/** Every row is at least the play button's 44 px, so the entry does not jump as files open. */
const ROW = 'flex min-h-11 items-center gap-3';

/** The track drawn while a file opens, and in place of the slider when its length is unknown. */
const LINE = 'h-0.5 min-w-0 flex-1 bg-gray-200 dark:bg-zinc-800';

/**
 * The slider drawn by the page, not the engine: a 2 px track like LINE and a
 * 12 px dot, the same in Chrome and Safari. The native one is a thin dot in
 * Chrome and a wide pill in Safari, and Safari draws no focus ring
 * (box-shadow) on a native range input; with appearance none it does.
 */
const SLIDER = [
  'h-11 min-w-0 flex-1 cursor-pointer appearance-none bg-transparent',
  '[&::-webkit-slider-runnable-track]:h-0.5 [&::-webkit-slider-runnable-track]:bg-gray-200 dark:[&::-webkit-slider-runnable-track]:bg-zinc-800',
  '[&::-webkit-slider-thumb]:-mt-[5px] [&::-webkit-slider-thumb]:size-3 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-gray-800 dark:[&::-webkit-slider-thumb]:bg-zinc-200',
].join(' ');

export function EntryAudio({
  dataKey,
  audio,
  label,
  onExpired,
}: {
  dataKey: CryptoKey;
  audio: DiaryAudioRef[];
  /** The entry's time, for names: "play audio 1 of 2, 7:42 pm entry". */
  label: string;
  onExpired: () => void;
}) {
  const group = useRef<HTMLDivElement>(null);
  const near = useNear(group);
  const [rows, setRows] = useState<Row[]>(() => audio.map(() => ({ kind: 'loading' })));

  useEffect(() => {
    if (!near) return;
    let live = true;
    const urls: string[] = [];
    const settle = (i: number, row: Row) =>
      setRows((all) => all.map((r, j) => (j === i ? row : r)));
    audio.forEach((file, i) => {
      readSealed(
        dataKey,
        `/api/diary/audio/${encodeURIComponent(file.id)}`,
        audioAad(file.id),
        file.t
      ).then(
        (blob) => {
          if (!live) return;
          if (blob === 'ended') return onExpired();
          const url = URL.createObjectURL(blob);
          urls.push(url);
          settle(i, { kind: 'ready', url });
        },
        () => {
          if (live) settle(i, { kind: 'failed' });
        }
      );
    });
    // Each player stops and lets go of its source in its own cleanup (in
    // Player), in the same synchronous pass as this one.
    return () => {
      live = false;
      for (const url of urls) URL.revokeObjectURL(url);
    };
  }, [near, dataKey, audio, onExpired]);

  const name = (i: number) => `audio ${i + 1} of ${audio.length}, ${label} entry`;

  return (
    <div
      ref={group}
      role="group"
      aria-label={`audio, ${label} entry`}
      className="mt-3 first:mt-0 max-w-md space-y-1"
    >
      {rows.map((row, i) => {
        const file = audio[i];
        if (row.kind === 'ready')
          return (
            <Player
              key={file.id}
              url={row.url}
              name={name(i)}
              // Decrypted, but the browser could not play it: offered as a download.
              onUnplayable={() =>
                setRows((all) =>
                  all.map((r, j) =>
                    j === i && r.kind === 'ready' ? { kind: 'download', url: r.url } : r
                  )
                )
              }
            />
          );
        if (row.kind === 'download')
          return (
            <p
              key={file.id}
              className={`${ROW} text-sm text-gray-500 dark:text-zinc-400`}
            >
              <span>
                can&apos;t play this audio here ·{' '}
                <a
                  href={row.url}
                  download={`audio-${file.id}.${DIARY_AUDIO_EXT[file.t]}`}
                  className={`underline-offset-2 hover:text-gray-900 hover:underline dark:hover:text-zinc-100 ${FOCUS_RING}`}
                >
                  download
                </a>
              </span>
            </p>
          );
        if (row.kind === 'failed')
          return (
            <p
              key={file.id}
              className={`${ROW} text-sm italic leading-snug text-gray-500 dark:text-zinc-400`}
            >
              (couldn&apos;t open this audio)
            </p>
          );
        return (
          <div
            key={file.id}
            role="status"
            aria-label={`opening ${name(i)}`}
            className={ROW}
          >
            <span
              aria-hidden="true"
              className="size-11 shrink-0 rounded-full bg-gray-100 dark:bg-zinc-900 motion-safe:animate-pulse"
            />
            <span aria-hidden="true" className={LINE} />
          </div>
        );
      })}
    </div>
  );
}

/** One opened file: play/pause, where it is, and its time. */
function Player({
  url,
  name,
  onUnplayable,
}: {
  url: string;
  name: string;
  onUnplayable: () => void;
}) {
  const media = useRef<HTMLAudioElement>(null);
  /** Seconds, once the browser knows a finite length; null until then (or never). */
  const [duration, setDuration] = useState<number | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [playing, setPlaying] = useState(false);

  // The source is set here, not as a prop, so that taking it away when the
  // row leaves is undone if React mounts the same element again.
  useEffect(() => {
    const el = media.current;
    if (!el) return;
    el.src = url;
    return () => {
      if (nowPlaying === el) nowPlaying = null;
      el.pause();
      el.removeAttribute('src');
      el.load();
    };
  }, [url]);

  /** Takes the browser's length only when it is a real one (a live-recorded WebM says Infinity). */
  function measure(el: HTMLAudioElement) {
    if (Number.isFinite(el.duration) && el.duration > 0) setDuration(el.duration);
  }

  function toggle() {
    const el = media.current;
    if (!el) return;
    if (!el.paused) return el.pause();
    // play() rejects when a pause or the lock interrupts it before it starts,
    // and when the file cannot be decoded; the pause and error events already
    // tell the row what happened.
    el.play().catch(() => {});
  }

  return (
    <div className={ROW}>
      <audio
        ref={media}
        preload="metadata"
        hidden
        onLoadedMetadata={(e) => measure(e.currentTarget)}
        onDurationChange={(e) => measure(e.currentTarget)}
        onTimeUpdate={(e) => setElapsed(e.currentTarget.currentTime)}
        onPlay={(e) => {
          const el = e.currentTarget;
          if (nowPlaying && nowPlaying !== el) nowPlaying.pause();
          nowPlaying = el;
          setPlaying(true);
        }}
        onPause={(e) => {
          if (nowPlaying === e.currentTarget) nowPlaying = null;
          setPlaying(false);
        }}
        onEnded={(e) => {
          // Back to the start, so the row shows the total again and play starts over.
          // The total as now known: WebKit refines an Ogg file's length once it
          // has played to the end without saying so in a durationchange.
          measure(e.currentTarget);
          e.currentTarget.currentTime = 0;
          setElapsed(0);
        }}
        onError={onUnplayable}
      />
      <button
        type="button"
        aria-label={`${playing ? 'pause' : 'play'} ${name}`}
        // FOCUS_RING carries rounded-xs, which would otherwise square the ring off.
        className={`inline-flex size-11 shrink-0 items-center justify-center rounded-full border border-gray-200 text-gray-800 hover:border-gray-400 dark:border-zinc-800 dark:text-zinc-200 dark:hover:border-zinc-600 transition-colors ${FOCUS_RING} rounded-full!`}
        onClick={toggle}
      >
        <svg
          aria-hidden="true"
          width="16"
          height="16"
          viewBox="0 0 16 16"
          fill="currentColor"
        >
          {playing ? (
            <path d="M4 2.5h2.75v11H4zM9.25 2.5H12v11H9.25z" />
          ) : (
            <path d="M5 2.4v11.2a.5.5 0 0 0 .76.43l9-5.6a.5.5 0 0 0 0-.86l-9-5.6A.5.5 0 0 0 5 2.4z" />
          )}
        </svg>
      </button>
      {duration === null ? (
        <span aria-hidden="true" className={LINE} />
      ) : (
        <input
          type="range"
          min={0}
          max={duration}
          step="any"
          value={Math.min(elapsed, duration)}
          aria-label={`position, ${name}`}
          aria-valuetext={sliderTime(elapsed, duration)}
          className={`${SLIDER} ${FOCUS_RING}`}
          onChange={(e) => {
            const at = Number(e.currentTarget.value);
            if (media.current) media.current.currentTime = at;
            setElapsed(at);
          }}
        />
      )}
      {/* One grid cell holding the time and, unseen, its widest form ("total /
          total", digits all one width), so the slider keeps its length as the
          time grows from the total to "elapsed / total" when play starts. */}
      <span className="grid shrink-0 justify-items-start text-[13px] leading-5 tabular-nums tracking-tight text-gray-500 dark:text-zinc-400">
        <span className="col-start-1 row-start-1">
          {playerTime(elapsed, duration, playing)}
        </span>
        {duration !== null && (
          <span aria-hidden="true" className="invisible col-start-1 row-start-1">
            {`${clock(duration)} / ${clock(duration)}`}
          </span>
        )}
      </span>
    </div>
  );
}
