'use client';

// The diary as V reads it: every entry an agent wrote, newest day first, each
// day in the order it was lived. The server sends ciphertext only; entries
// are opened here with the data key and shown as plain text, never as HTML.

import { useCallback, useEffect, useRef, useState } from 'react';
import { EntryPhotos } from '@/components/diary/photo';
import { DIARY_PROOF_HEADER, entryAad, open } from '@/lib/diary/crypto.mjs';
import { dayIn, formatDay, formatTime, isoIn } from '@/lib/diary/day';
import { type DiaryPhotoRef, diaryEntryPlainSchema } from '@/lib/diary/schema';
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

/** An entry once opened; `text` is null when it could not be read, '' when it is photos only. */
type Shown = {
  id: string;
  a: number;
  text: string | null;
  via: string | null;
  photos: DiaryPhotoRef[];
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
      /** The browser's day when the timeline loaded: "today" and "yesterday" labels. */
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
      via: plain.via,
      photos: plain.photos ?? [],
    };
  } catch {
    return { id: entry.id, a: entry.a, text: null, via: null, photos: [] };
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

function previousDay(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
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
  const yesterday = previousDay(today);
  return (
    <div>
      {byDay(listing.entries, tz).map(({ day, entries }) => (
        <section key={day} aria-labelledby={`day-${day}`} className="mb-10 last:mb-0">
          <h2
            id={`day-${day}`}
            className="sticky top-0 z-10 -mx-3 bg-white/90 px-3 py-2 text-sm font-medium tracking-tight text-gray-900 backdrop-blur-sm dark:bg-zinc-950/90 dark:text-zinc-100"
          >
            {formatDay(day)}
            {(day === today || day === yesterday) && (
              <span className="font-normal text-gray-500 dark:text-zinc-400">
                {' '}
                · {day === today ? 'today' : 'yesterday'}
              </span>
            )}
          </h2>
          <ol className="space-y-1">
            {entries.map((entry) => (
              <EntryRow
                key={entry.id}
                entry={entry}
                dataKey={dataKey}
                tz={tz}
                proof={proof}
                onDeleted={removed}
                onExpired={onExpired}
              />
            ))}
          </ol>
        </section>
      ))}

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
  onDeleted,
  onExpired,
}: {
  entry: Shown;
  dataKey: CryptoKey;
  tz: string;
  proof: string;
  onDeleted: (id: string) => void;
  onExpired: () => void;
}) {
  const [deleting, setDeleting] = useState<Deleting>('idle');
  const askButton = useRef<HTMLButtonElement>(null);
  const confirmButton = useRef<HTMLButtonElement>(null);
  const asked = useRef(false);

  useEffect(() => {
    if (deleting === 'confirm') confirmButton.current?.focus();
    // Back from a cancelled confirm: focus returns where it was.
    else if (deleting === 'idle' && asked.current) askButton.current?.focus();
  }, [deleting]);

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
  return (
    <li className="-mx-3 grid grid-cols-[4.25rem_minmax(0,1fr)] items-baseline gap-x-4 rounded-xl px-3 py-4 transition-colors hover:bg-gray-50 focus-within:bg-gray-50 dark:hover:bg-zinc-900/60 dark:focus-within:bg-zinc-900/60 sm:grid-cols-[5rem_minmax(0,1fr)] sm:gap-x-6">
      <time
        dateTime={isoIn(entry.a, tz)}
        className="text-sm tabular-nums tracking-tight text-gray-500 dark:text-zinc-400"
      >
        {time}
      </time>
      <div className="min-w-0">
        {entry.text === null ? (
          <p className="italic leading-relaxed text-gray-500 dark:text-zinc-400">
            (couldn&apos;t read this entry)
          </p>
        ) : (
          entry.text !== '' && (
            <p className="whitespace-pre-wrap wrap-break-word leading-relaxed text-gray-800 dark:text-zinc-300">
              {entry.text}
            </p>
          )
        )}
        {entry.photos.length > 0 && (
          <EntryPhotos
            dataKey={dataKey}
            photos={entry.photos}
            label={time}
            onExpired={onExpired}
          />
        )}
        <div className="mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm text-gray-500 dark:text-zinc-400">
          {entry.via !== null && <span>via {entry.via}</span>}
          {deleting === 'idle' && entry.via !== null && <span aria-hidden="true">·</span>}
          {deleting === 'idle' && (
            <button
              ref={askButton}
              type="button"
              className={INLINE_ACTION}
              aria-label={`delete the ${time} entry`}
              onClick={() => {
                asked.current = true;
                setDeleting('confirm');
              }}
            >
              delete
            </button>
          )}
        </div>
        {deleting !== 'idle' && (
          <div
            role="group"
            aria-label={`delete the ${time} entry`}
            className="mt-2 flex flex-wrap items-baseline gap-x-4 gap-y-1 text-sm text-gray-500 dark:text-zinc-400"
            onKeyDown={(e) => {
              if (e.key === 'Escape' && deleting !== 'working') setDeleting('idle');
            }}
          >
            <span>
              {deleting === 'failed'
                ? "couldn't delete it. try again?"
                : 'delete this entry for good?'}
            </span>
            <span className="flex items-baseline gap-x-4">
              <button
                ref={confirmButton}
                type="button"
                className={DANGER_ACTION}
                disabled={deleting === 'working'}
                onClick={remove}
              >
                {deleting === 'working' ? 'deleting…' : 'yes, delete'}
              </button>
              <button
                type="button"
                className={INLINE_ACTION}
                disabled={deleting === 'working'}
                onClick={() => setDeleting('idle')}
              >
                keep
              </button>
            </span>
          </div>
        )}
      </div>
    </li>
  );
}
