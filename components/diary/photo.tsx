'use client';

// An entry's photos under its text. The server answers ciphertext only; each
// photo is opened here with the data key and shown from a blob: URL, which is
// revoked when the entry leaves the page (lock, delete, another view). Photos
// load only once their entry comes near the screen.

import { useEffect, useRef, useState } from 'react';
import { openBytes, photoAad } from '@/lib/diary/crypto.mjs';
import type { DiaryPhotoRef } from '@/lib/diary/schema';
import { FOCUS_RING } from '@/lib/styles';

type Tile =
  | { kind: 'loading' }
  | { kind: 'shown'; url: string }
  /** The browser can't show it (HEIC outside Safari): saved instead. */
  | { kind: 'download'; url: string }
  | { kind: 'failed' };

/** The photo's plain bytes, or 'ended' when the session is gone. */
async function readPhoto(key: CryptoKey, photo: DiaryPhotoRef): Promise<Blob | 'ended'> {
  const res = await fetch(`/api/diary/photos/${encodeURIComponent(photo.id)}`);
  if (res.status === 401) return 'ended';
  if (!res.ok) throw new Error(String(res.status));
  const body = new Uint8Array(await res.arrayBuffer());
  return new Blob([await openBytes(key, body, photoAad(photo.id))], { type: photo.t });
}

const TILE =
  'relative block aspect-4/3 w-full overflow-hidden rounded-lg bg-gray-100 dark:bg-zinc-900';

export function EntryPhotos({
  dataKey,
  photos,
  label,
  onExpired,
}: {
  dataKey: CryptoKey;
  photos: DiaryPhotoRef[];
  /** The entry's time, for names: "photo 1 of 2, 7:42 pm entry". */
  label: string;
  onExpired: () => void;
}) {
  const grid = useRef<HTMLDivElement>(null);
  const openers = useRef<(HTMLButtonElement | null)[]>([]);
  const dialog = useRef<HTMLDialogElement>(null);
  const [near, setNear] = useState(false);
  const [tiles, setTiles] = useState<Tile[]>(() =>
    photos.map(() => ({ kind: 'loading' }))
  );
  const [opened, setOpened] = useState<number | null>(null);

  useEffect(() => {
    const el = grid.current;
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
  }, []);

  useEffect(() => {
    if (!near) return;
    let live = true;
    const urls: string[] = [];
    const settle = (i: number, tile: Tile) =>
      setTiles((all) => all.map((t, j) => (j === i ? tile : t)));
    photos.forEach((photo, i) => {
      readPhoto(dataKey, photo).then(
        (blob) => {
          if (!live) return;
          if (blob === 'ended') return onExpired();
          const url = URL.createObjectURL(blob);
          urls.push(url);
          settle(i, { kind: 'shown', url });
        },
        () => {
          if (live) settle(i, { kind: 'failed' });
        }
      );
    });
    return () => {
      live = false;
      for (const url of urls) URL.revokeObjectURL(url);
    };
  }, [near, dataKey, photos, onExpired]);

  useEffect(() => {
    if (opened !== null) dialog.current?.showModal();
  }, [opened]);

  const name = (i: number) => `photo ${i + 1} of ${photos.length}, ${label} entry`;
  const shown = opened === null ? null : tiles[opened];

  return (
    <div
      ref={grid}
      role="group"
      aria-label={`photos, ${label} entry`}
      // Two to a row; one photo alone is a single tile, not half a row.
      className={`mt-3 grid gap-2 first:mt-0 ${photos.length === 1 ? 'max-w-64 grid-cols-1' : 'grid-cols-2'}`}
    >
      {tiles.map((tile, i) => {
        const photo = photos[i];
        if (tile.kind === 'shown')
          return (
            <button
              key={photo.id}
              ref={(el) => {
                openers.current[i] = el;
              }}
              type="button"
              aria-label={`open ${name(i)}`}
              // FOCUS_RING carries rounded-xs, which would otherwise win over the tile's corners.
              className={`${TILE} ${FOCUS_RING} rounded-lg! transition-opacity hover:opacity-90`}
              onClick={() => setOpened(i)}
            >
              <img
                src={tile.url}
                alt=""
                className="h-full w-full object-cover"
                onError={() =>
                  unshowable(i, /^image\/hei[cf]$/.test(photo.t) ? 'download' : 'failed')
                }
              />
            </button>
          );
        if (tile.kind === 'download')
          return (
            <p
              key={photo.id}
              className={`${TILE} flex items-center justify-center p-2 text-center text-xs text-gray-500 dark:text-zinc-400`}
            >
              <span>
                photo ·{' '}
                <a
                  href={tile.url}
                  download={`photo-${photo.id}.${photo.t.slice('image/'.length)}`}
                  className={`underline-offset-2 hover:text-gray-900 hover:underline dark:hover:text-zinc-100 ${FOCUS_RING}`}
                >
                  download
                </a>
              </span>
            </p>
          );
        if (tile.kind === 'failed')
          return (
            <p
              key={photo.id}
              className={`${TILE} flex items-center justify-center p-2 text-center text-xs italic leading-snug text-gray-500 dark:text-zinc-400`}
            >
              (couldn&apos;t open this photo)
            </p>
          );
        return (
          <div
            key={photo.id}
            role="status"
            aria-label={`opening ${name(i)}`}
            className={`${TILE} motion-safe:animate-pulse`}
          />
        );
      })}

      {opened !== null && shown?.kind === 'shown' && (
        <dialog
          ref={dialog}
          aria-label={name(opened)}
          className="m-0 h-dvh max-h-none w-dvw max-w-none bg-transparent p-0 backdrop:bg-white/95 dark:backdrop:bg-zinc-950/95"
          onClose={() => {
            const from = opened;
            setOpened(null);
            openers.current[from]?.focus();
          }}
        >
          <div
            className="flex h-full w-full items-center justify-center p-4 sm:p-10"
            onClick={(e) => {
              // The space around the photo closes it too; Escape and the button are the keyboard's way.
              if (e.target === e.currentTarget) dialog.current?.close();
            }}
          >
            <img
              src={shown.url}
              alt={name(opened)}
              className="max-h-full max-w-full rounded-lg object-contain"
            />
          </div>
          <button
            type="button"
            className={`absolute right-3 top-3 bg-white/80 px-3 py-1.5 text-sm text-gray-600 hover:text-gray-900 dark:bg-zinc-900/80 dark:text-zinc-300 dark:hover:text-zinc-100 transition-colors ${FOCUS_RING} rounded-md!`}
            onClick={() => dialog.current?.close()}
          >
            close
          </button>
        </dialog>
      )}
    </div>
  );

  /** A decrypted photo the browser could not draw. */
  function unshowable(i: number, kind: 'download' | 'failed') {
    setTiles((all) =>
      all.map((t, j) =>
        j === i && t.kind === 'shown'
          ? kind === 'download'
            ? { kind, url: t.url }
            : { kind }
          : t
      )
    );
  }
}
