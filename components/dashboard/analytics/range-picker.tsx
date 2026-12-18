'use client';

import Link, { useLinkStatus } from 'next/link';
import { FOCUS_RING } from '@/lib/styles';
import type { AnalyticsRange } from '@/lib/validation';

const RANGES: { range: AnalyticsRange; label: string }[] = [
  { range: 'today', label: 'today' },
  { range: '7d', label: '7 days' },
  { range: '30d', label: '30 days' },
  { range: '90d', label: '90 days' },
  { range: '12m', label: 'year' },
];

// 44 px tall so a thumb hits it; on a phone the five share the row.
const ITEM =
  'flex min-h-11 flex-1 items-center justify-center whitespace-nowrap border-l border-gray-200 px-1 first:rounded-l-lg first:border-l-0 last:rounded-r-lg sm:flex-none sm:px-3 dark:border-zinc-800';

/** Pulses the tapped label while the new numbers load (the links skip prefetch). */
function Label({ text }: { text: string }) {
  const { pending } = useLinkStatus();
  return <span className={pending ? 'animate-pulse' : undefined}>{text}</span>;
}

/** `extra` is appended to each range's query (`&me=1&group=…`), so it survives a range change. */
export function RangePicker({
  current,
  extra = '',
}: {
  current: AnalyticsRange;
  extra?: string;
}) {
  return (
    <nav
      aria-label="time range"
      className="flex w-full rounded-lg border border-gray-200 text-sm sm:w-auto dark:border-zinc-800"
    >
      {RANGES.map(({ range, label }) =>
        range === current ? (
          <span
            key={range}
            aria-current="page"
            className={`${ITEM} bg-gray-100 font-medium text-gray-900 dark:bg-zinc-900 dark:text-zinc-100`}
          >
            {label}
          </span>
        ) : (
          <Link
            key={range}
            href={`?range=${range}${extra}`}
            prefetch={false}
            className={`${ITEM} text-gray-500 transition-colors hover:text-gray-900 dark:text-zinc-400 dark:hover:text-zinc-100 ${FOCUS_RING}`}
          >
            <Label text={label} />
          </Link>
        )
      )}
    </nav>
  );
}
