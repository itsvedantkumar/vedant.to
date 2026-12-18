'use client';

import { useEffect, useState } from 'react';
import type { LiveView } from '@/lib/dashboard/page-titles';
import { formatCount } from '@/lib/posthog/format';
import { pollLive } from './live-poll';
import { BarList, ERROR, Failed, MUTED } from './ui';

/**
 * People on the site in the last 30 minutes, refreshed once a minute while the
 * tab is in view (./live-poll). A failed refresh keeps the last numbers.
 */
export function LiveCard({ initial, mine }: { initial: LiveView | null; mine: boolean }) {
  const [view, setView] = useState(initial);
  const [stale, setStale] = useState(false);

  useEffect(
    () =>
      pollLive({
        mine,
        fetch: (url, init) => fetch(url, init),
        isVisible: () => document.visibilityState === 'visible',
        watchVisibility: (listener) => {
          document.addEventListener('visibilitychange', listener);
          return () => document.removeEventListener('visibilitychange', listener);
        },
        onUpdate: (update) => {
          if (!update.stale) setView(update.view);
          setStale(update.stale);
        },
      }),
    [mine]
  );

  if (!view) return <Failed />;
  const busiest = Math.max(...view.perMinute, 0);
  return (
    <>
      <p
        aria-live="polite"
        className="text-4xl font-medium tabular-nums tracking-tight text-gray-900 dark:text-zinc-100"
      >
        {formatCount(view.people)}
      </p>
      <p className={MUTED}>
        {view.people === 1 ? 'person' : 'people'} in the last 30 minutes
      </p>
      <div
        role="img"
        aria-label={`people per minute over the last 30 minutes; the busiest minute had ${formatCount(busiest)}`}
        className="mt-3.5 flex h-14 items-end gap-0.5"
      >
        {view.perMinute.map((people, i) => (
          <div
            key={i}
            className={`flex-1 ${people ? 'rounded-[1px] bg-blue-600 dark:bg-blue-400' : 'h-px bg-gray-200 dark:bg-zinc-800'}`}
            style={people ? { height: `${(people / busiest) * 100}%` } : undefined}
          />
        ))}
      </div>
      <p aria-hidden className={`mt-1 mb-3.5 flex justify-between text-[11px] ${MUTED}`}>
        <span>30 min ago</span>
        <span>now</span>
      </p>
      {view.pages.length === 0 ? (
        <p className={MUTED}>nobody is on the site right now.</p>
      ) : (
        <BarList
          unit="people"
          rows={view.pages.map((page) => ({ label: page.label, count: page.people }))}
        />
      )}
      {stale && (
        <p role="status" className={`mt-3 text-sm ${ERROR}`}>
          couldn’t update; trying again in a minute.
        </p>
      )}
    </>
  );
}
