'use client';

// The diary as V reads it: every entry an agent wrote, newest day first, each
// day in the order it was lived. The server sends ciphertext only; entries
// are opened here with the data key and shown as plain text, never as HTML.

import { useCallback, useEffect, useRef, useState } from 'react';
import { EntryAudio } from '@/components/diary/audio';
import { EntryPhotos } from '@/components/diary/photo';
import { EntryVideo } from '@/components/diary/video';
import { DIARY_PROOF_HEADER, entryAad, open } from '@/lib/diary/crypto.mjs';
import { dayIn, formatTime, headingDay, isoIn } from '@/lib/diary/day';
import {
  type DiaryAudioRef,
  type DiaryPhotoRef,
  type DiaryVideoRef,
  diaryEntryPlainSchema,
} from '@/lib/diary/schema';
import type { ListedEntry } from '@/lib/diary/store';
import { FOCUS_RING } from '@/lib/styles';

/** Quiet text buttons: header nav, secondary actions. */
export const QUIET_BUTTON = `rounded-md px-2 py-1 text-sm text-gray-500 hover:text-gray-900 dark:text-zinc-400 dark:hover:text-zinc-100 transition-colors ${FOCUS_RING}`;

/** The one outlined button a screen leads with. */
export const BOX_BUTTON = `inline-flex items-center gap-2 rounded-lg border border-gray-200 px-4 py-2 text-sm tracking-tight text-gray-800 hover:border-gray-400 disabled:opacity-40 dark:border-zinc-800 dark:text-zinc-200 dark:hover:border-zinc-600 transition-colors ${FOCUS_RING}`;

/** Inline actions under an entry or a connection. */
export const INLINE_ACTION = `text-sm text-gray-500 underline-offset-2 hover:text-gray-900 hover:underline disabled:opacity-40 dark:text-zinc-400 dark:hover:text-zinc-100 transition-colors ${FOCUS_RING}`;

/** The second step of a destructive action. */
export const DANGER_ACTION = `text-sm font-medium text-red-600 underline-offset-2 hover:underline disabled:opacity-40 dark:text-red-400 ${FOCUS_RING}`;

export const browserZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** An entry once opened; `text` is null when it could not be read, '' when it is files only. */
type Shown = {
  id: string;
  a: number;
  text: string | null;
  photos: DiaryPhotoRef[];
  audio: DiaryAudioRef[];
  video: DiaryVideoRef[];
};

type EntriesPage = { entries: ListedEntry[]; next: number | null };

/** The server no longer takes this session (12-hour cap, revoked): the page locks. */
class SessionEnded extends Error {}

type Listing =
  | { kind: 'loading' }
  | { kind: 'failed' }
  | {
      kind: 'ready';
      entries: Shown[];
      /** Where the next older page starts; null when none is left. */
      next: number | null;
      older: 'idle' | 'loading' | 'failed';
      /** The browser's day when the timeline loaded: days in another year show it. */
      today: string;
    };

async function readEntry(key: CryptoKey, entry: ListedEntry): Promise<Shown> {
  try {
    const sealed = { iv: entry.iv, ct: entry.ct };
    const plain = diaryEntryPlainSchema.parse(
      JSON.parse(await open(key, sealed, entryAad(entry.id)))
    );
    return {
      id: entry.id,
      a: entry.a,
      text: plain.text,
      photos: plain.photos ?? [],
      audio: plain.audio ?? [],
      video: plain.video ?? [],
    };
  } catch {
    return { id: entry.id, a: entry.a, text: null, photos: [], audio: [], video: [] };
  }
}

/** One page of the timeline, newest first, opened. */
async function fetchPage(
  key: CryptoKey,
  before?: number
): Promise<{ entries: Shown[]; next: number | null }> {
  const query = before === undefined ? '' : `?before=${before}`;
  const res = await fetch(`/api/diary/entries${query}`);
  if (res.status === 401) throw new SessionEnded();
  if (!res.ok) throw new Error(String(res.status));
  const page: EntriesPage = await res.json();
  return {
    entries: await Promise.all(page.entries.map((e) => readEntry(key, e))),
    next: page.next,
  };
}

/** Entries (newest first) by day in `tz`: newest day first, each day oldest first. */
function byDay(entries: Shown[], tz: string): { day: string; entries: Shown[] }[] {
  const days = new Map<string, Shown[]>();
  for (const entry of entries) {
    const day = dayIn(entry.a, tz);
    const list = days.get(day);
    if (list) list.push(entry);
    else days.set(day, [entry]);
  }
  return [...days].map(([day, list]) => ({ day, entries: list.toReversed() }));
}

export function Timeline({
  dataKey,
  proof,
  onConnect,
  onExpired,
}: {
  dataKey: CryptoKey;
  /** The manage proof (lib/diary/unlock.ts KeyHolder), which deleting needs. */
  proof: string;
  onConnect: () => void;
  onExpired: () => void;
}) {
  const [listing, setListing] = useState<Listing>({ kind: 'loading' });
  const [tz] = useState(browserZone);
  /** The one entry whose options (delete) are open. */
  const [openId, setOpenId] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    fetchPage(dataKey).then(
      (page) => {
        if (live)
          setListing({
            kind: 'ready',
            ...page,
            older: 'idle',
            today: dayIn(Date.now(), tz),
          });
      },
      (err) => {
        if (!live) return;
        if (err instanceof SessionEnded) onExpired();
        else setListing({ kind: 'failed' });
      }
    );
    return () => {
      live = false;
    };
  }, [dataKey, tz, onExpired]);

  const loadOlder = useCallback(async () => {
    if (listing.kind !== 'ready' || listing.next === null) return;
    const shown = listing.entries;
    setListing({ ...listing, older: 'loading' });
    try {
      const page = await fetchPage(dataKey, listing.next);
      const seen = new Set(shown.map((e) => e.id));
      setListing({
        ...listing,
        entries: [...shown, ...page.entries.filter((e) => !seen.has(e.id))],
        next: page.next,
        older: 'idle',
      });
    } catch (err) {
      if (err instanceof SessionEnded) onExpired();
      else setListing({ ...listing, older: 'failed' });
    }
  }, [dataKey, listing, onExpired]);

  const removed = useCallback((id: string) => {
    setListing((l) =>
      l.kind === 'ready' ? { ...l, entries: l.entries.filter((e) => e.id !== id) } : l
    );
  }, []);

  if (listing.kind === 'loading') {
    return (
      <p role="status" className="text-sm text-gray-500 dark:text-zinc-400">
        opening your diary…
      </p>
    );
  }
  if (listing.kind === 'failed') {
    return (
      <p
        role="alert"
        className="text-sm leading-relaxed text-gray-500 dark:text-zinc-400"
      >
        couldn&apos;t load your diary. lock and unlock to try again.
      </p>
    );
  }
  if (listing.entries.length === 0) return <EmptyState onConnect={onConnect} />;
  const { today } = listing;
  return (
    <div>
      <div className="space-y-16">
        {byDay(listing.entries, tz).map(({ day, entries }) => (
          <section key={day} aria-labelledby={`day-${day}`}>
            <h2
              id={`day-${day}`}
              className="mb-6 border-b border-gray-200 pb-3 text-xl font-semibold tracking-tight text-gray-900 dark:border-zinc-800 dark:text-zinc-100"
            >
              {headingDay(day, today)}
            </h2>
            <ol className="space-y-7">
              {entries.map((entry) => (
                <EntryRow
                  key={entry.id}
                  entry={entry}
                  dataKey={dataKey}
                  tz={tz}
                  proof={proof}
                  open={openId === entry.id}
                  onOpen={setOpenId}
                  onDeleted={removed}
                  onExpired={onExpired}
                />
              ))}
            </ol>
          </section>
        ))}
      </div>

      {(listing.next !== null || listing.older === 'failed') && (
        <div className="mt-12 flex flex-col items-center gap-3">
          <button
            type="button"
            className={BOX_BUTTON}
            onClick={loadOlder}
            disabled={listing.older === 'loading'}
          >
            {listing.older === 'loading' ? 'loading…' : 'load older'}
          </button>
          {listing.older === 'failed' && (
            <p role="alert" className="text-sm text-gray-500 dark:text-zinc-400">
              couldn&apos;t load older entries. try again.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function EmptyState({ onConnect }: { onConnect: () => void }) {
  return (
    <section
      aria-labelledby="diary-empty"
      className="rounded-2xl border border-dashed border-gray-200 px-6 py-12 text-center dark:border-zinc-800 sm:px-10"
    >
      <h2
        id="diary-empty"
        className="text-lg font-medium tracking-tight text-gray-900 dark:text-zinc-100"
      >
        nothing written yet
      </h2>
      <p className="mx-auto mt-3 max-w-[42ch] leading-relaxed text-gray-500 dark:text-zinc-400">
        an agent writes this diary for you. connect one (instinct on whatsapp, or any
        agent that can use a link), then tell it what to keep.
      </p>
      <button type="button" className={`${BOX_BUTTON} mt-8`} onClick={onConnect}>
        connect an agent <span aria-hidden="true">→</span>
      </button>
    </section>
  );
}

type Deleting = 'idle' | 'confirm' | 'working' | 'failed';

function EntryRow({
  entry,
  dataKey,
  tz,
  proof,
  open,
  onOpen,
  onDeleted,
  onExpired,
}: {
  entry: Shown;
  dataKey: CryptoKey;
  tz: string;
  proof: string;
  /** Its options are showing; one entry at a time. */
  open: boolean;
  /** Opens an entry's options (by id), or closes them (null). */
  onOpen: (id: string | null) => void;
  onDeleted: (id: string) => void;
  onExpired: () => void;
}) {
  const [deleting, setDeleting] = useState<Deleting>('idle');
  const row = useRef<HTMLLIElement>(null);
  const timeButton = useRef<HTMLButtonElement>(null);
  const askButton = useRef<HTMLButtonElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const asked = useRef(false);
  // A confirm left behind when the options closed is not shown; a delete in
  // flight, or its failure, stays in view.
  const step = !open && deleting === 'confirm' ? 'idle' : deleting;

  useEffect(() => {
    if (deleting === 'confirm') confirmButton.current?.focus();
    // Back from a cancelled confirm: focus returns where it was.
    else if (deleting === 'idle' && asked.current) askButton.current?.focus();
  }, [deleting]);

  // Escape closes the options wherever focus is, and gives focus back to the
  // time when it was inside the entry.
  useEffect(() => {
    if (!open) return;
    const close = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || deleting === 'working') return;
      if (row.current?.contains(document.activeElement)) timeButton.current?.focus();
      onOpen(null);
    };
    document.addEventListener('keydown', close);
    return () => document.removeEventListener('keydown', close);
  }, [open, deleting, onOpen]);

  function toggle() {
    if (open) return onOpen(null);
    asked.current = false;
    setDeleting((d) => (d === 'working' ? d : 'idle'));
    onOpen(entry.id);
  }

  /** A tap on the text opens the options; a click that ends a text selection doesn't. */
  function tapText() {
    if (document.getSelection()?.isCollapsed === false) return;
    toggle();
  }

  async function remove() {
    setDeleting('working');
    try {
      const res = await fetch(`/api/diary/entries/${encodeURIComponent(entry.id)}`, {
        method: 'DELETE',
        headers: { [DIARY_PROOF_HEADER]: proof },
      });
      // 404: already gone (another tab, or the agent deleted it).
      if (res.ok || res.status === 404) onDeleted(entry.id);
      else if (res.status === 401) onExpired();
      else setDeleting('failed');
    } catch {
      setDeleting('failed');
    }
  }

  const time = formatTime(entry.a, tz);
  const actions = `entry-${entry.id}-actions`;
  // Actions keep a 44 px tap target without spacing the lines apart.
  const tap = '-my-3 py-3';
  return (
    <li ref={row}>
      <button
        ref={timeButton}
        type="button"
        aria-expanded={open}
        aria-controls={open ? actions : undefined}
        aria-label={`${time}, entry options`}
        className={`-mt-5 -mb-1 block w-fit pt-5 pb-1 pr-3 text-left text-[13px] leading-5 tabular-nums tracking-tight text-gray-500 hover:text-gray-900 aria-expanded:text-gray-900 dark:text-zinc-400 dark:hover:text-zinc-100 dark:aria-expanded:text-zinc-100 transition-colors ${FOCUS_RING}`}
        onClick={toggle}
      >
        <time dateTime={isoIn(entry.a, tz)}>{time}</time>
      </button>
      <div className="mt-1">
        {entry.text === null ? (
          <p
            className="italic leading-relaxed text-gray-500 dark:text-zinc-400"
            onClick={tapText}
          >
            (couldn&apos;t read this entry)
          </p>
        ) : (
          entry.text !== '' && (
            <p
              className="whitespace-pre-wrap wrap-break-word leading-relaxed text-gray-800 dark:text-zinc-300"
              onClick={tapText}
            >
              {entry.text}
            </p>
          )
        )}
        {entry.video.map((video) => (
          <EntryVideo
            key={video.parts[0]}
            dataKey={dataKey}
            video={video}
            label={time}
            onExpired={onExpired}
          />
        ))}
        {entry.audio.length > 0 && (
          <EntryAudio
            dataKey={dataKey}
            audio={entry.audio}
            label={time}
            onExpired={onExpired}
          />
        )}
        {entry.photos.length > 0 && (
          <EntryPhotos
            dataKey={dataKey}
            photos={entry.photos}
            label={time}
            onExpired={onExpired}
          />
        )}
      </div>
      {step === 'idle' ? (
        open && (
          <div id={actions} className="mt-2 flex text-sm">
            <button
              ref={askButton}
              type="button"
              className={`${INLINE_ACTION} ${tap}`}
              aria-label={`delete the ${time} entry`}
              onClick={() => {
                asked.current = true;
                setDeleting('confirm');
              }}
            >
              delete
            </button>
          </div>
        )
      ) : (
        <div
          id={actions}
          role="group"
          aria-label={`delete the ${time} entry`}
          className="mt-2 flex flex-wrap items-baseline gap-x-4 gap-y-1 text-sm text-gray-500 dark:text-zinc-400"
        >
          <span>
            {step === 'failed'
              ? "couldn't delete it. try again?"
              : 'delete this entry for good?'}
          </span>
          <span className="flex items-baseline gap-x-4">
            <button
              ref={confirmButton}
              type="button"
              className={`${DANGER_ACTION} ${tap}`}
              disabled={step === 'working'}
              onClick={remove}
            >
              {step === 'working' ? 'deleting…' : 'yes, delete'}
            </button>
            <button
              type="button"
              className={`${INLINE_ACTION} ${tap}`}
              disabled={step === 'working'}
              onClick={() => setDeleting('idle')}
            >
              keep
            </button>
          </span>
        </div>
      )}
    </li>
  );
}
