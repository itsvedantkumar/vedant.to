// Pieces every analytics card shares, server and client alike: no hooks and no
// server imports, so the "right now" card can use them without pulling the
// map or the flow chart into the browser.
import Link from 'next/link';
import { formatCount } from '@/lib/posthog/format';
import { FOCUS_RING } from '@/lib/styles';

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

/** `href` makes the row a link (a group card's row opens that group's visitors). */
export type BarRow = { label: string; count: number; note?: string; href?: string };

/**
 * Ranked rows, each with a bar as wide as its share of the largest. Linked
 * rows are 44 px tall each, so a thumb hits one, and take the gap into them.
 */
export function BarList({ rows, unit }: { rows: BarRow[]; unit?: string }) {
  const max = Math.max(...rows.map((row) => row.count), 1);
  const linked = rows.some((row) => row.href);
  return (
    <ol className={`grid text-sm ${linked ? '' : 'gap-2.5'}`}>
      {rows.map((row, i) => {
        const bar = <Bar row={row} unit={unit} max={max} />;
        return (
          // By position: two pages may share a title.
          <li key={i}>
            {row.href ? (
              <Link
                href={row.href}
                prefetch={false}
                className={`flex min-h-11 flex-col justify-center ${FOCUS_RING}`}
              >
                {bar}
              </Link>
            ) : (
              bar
            )}
          </li>
        );
      })}
    </ol>
  );
}

function Bar({ row, unit, max }: { row: BarRow; unit?: string; max: number }) {
  return (
    <>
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
    </>
  );
}
