// Pieces every analytics card shares, server and client alike: no hooks and no
// server imports, so the "right now" card can use them without pulling the
// map or the flow chart into the browser.
import { formatCount } from '@/lib/posthog/format';

export const H2 = 'font-medium text-gray-800 dark:text-zinc-200';
export const H3 = 'mt-4 mb-2 text-sm text-gray-500 dark:text-zinc-400';
export const MUTED = 'text-gray-500 dark:text-zinc-400';
export const ERROR = 'text-red-600 dark:text-red-400';

export const SECTION_ERROR = 'PostHog didn’t answer, try again in a minute.';

/** A card's own failure line: one query down never takes the page with it. */
export function Failed() {
  return <p className={ERROR}>{SECTION_ERROR}</p>;
}

export function Empty({ children = 'nobody yet.' }: { children?: string }) {
  return <p className={MUTED}>{children}</p>;
}

export type BarRow = { label: string; count: number; note?: string };

/** Ranked rows, each with a bar as wide as its share of the largest. */
export function BarList({ rows, unit }: { rows: BarRow[]; unit?: string }) {
  const max = Math.max(...rows.map((row) => row.count), 1);
  return (
    <ol className="grid gap-2.5 text-sm">
      {rows.map((row, i) => (
        // By position: two pages may share a title.
        <li key={i}>
          <div className="flex justify-between gap-3">
            <span className="min-w-0 truncate text-gray-900 dark:text-zinc-100">
              {row.label}
            </span>
            <span className="shrink-0 tabular-nums text-gray-800 dark:text-zinc-300">
              {formatCount(row.count)}
              {unit && <span className="sr-only">{` ${unit}`}</span>}
              {row.note && <span className={`text-xs ${MUTED}`}>{` · ${row.note}`}</span>}
            </span>
          </div>
          <div
            aria-hidden
            className="mt-1 h-1 rounded-xs bg-blue-600 dark:bg-blue-400"
            style={{ width: `${Math.max((row.count / max) * 100, 1)}%` }}
          />
        </li>
      ))}
    </ol>
  );
}
