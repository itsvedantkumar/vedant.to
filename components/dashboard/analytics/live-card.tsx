'use client';

import { useEffect, useState } from 'react';
import type { LiveView } from '@/lib/dashboard/page-titles';
import { formatCount } from '@/lib/posthog/format';
import { BarList, ERROR, Failed, MUTED } from './ui';

const REFRESH_MS = 60_000;

/**
 * People on the site in the last 30 minutes. Asks the live route once a
 * minute, and when the tab comes back into view; a hidden tab asks nothing,
 * so an open laptop does not spend the PostHog query budget.
 */
export function LiveCard({ initial }: { initial: LiveView | null }) {
  const [view, setView] = useState(initial);
  const [stale, setStale] = useState(false);

  useEffect(() => {
    let live = true;
    async function refresh() {
      if (document.visibilityState !== 'visible') return;
      try {
        const res = await fetch('/api/dashboard/analytics/live', { cache: 'no-store' });
        if (!res.ok) throw new Error(`live route answered ${res.status}`);
        const next = (await res.json()) as LiveView;
        if (live) {
          setView(next);
          setStale(false);
        }
      } catch {
        if (live) setStale(true);
      }
    }
    const timer = setInterval(refresh, REFRESH_MS);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      live = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, []);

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
