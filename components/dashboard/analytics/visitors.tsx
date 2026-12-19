// Visitor pieces the analytics page and the visitors pages share: the line that
// says who was left out (with the switch that brings the owner's own visitors
// back and the link to the quick looks), the line that sets what the server
// saw against what the script reported, and the rows of visitors. Server
// components: no hooks.
import { Fragment } from 'react';
import Link from 'next/link';
import { titleOf } from '@/lib/dashboard/page-titles';
import { formatCount } from '@/lib/posthog/format';
import { FOCUS_RING } from '@/lib/styles';
import type { VisitorSeen } from '@/lib/validation';
import type { ServerSince, Visitor } from '@/lib/visitors/read';
import {
  dayWords,
  depthOf,
  deviceWords,
  homeCountryOf,
  networkKindWords,
  placeWords,
  sectionOf,
  tagOf,
  visitorName,
  whenWords,
  type Tag,
  type View,
} from '@/lib/visitors/labels';
import { MUTED } from './ui';

/** `1 visit`, `12 visits`. */
export function counted(n: number, one: string, many = `${one}s`): string {
  return `${formatCount(n)} ${n === 1 ? one : many}`;
}

/** An underlined muted link, 44 px tall so a thumb hits it. */
export const LINE_LINK = `inline-flex min-h-11 items-center underline underline-offset-3 hover:text-blue-600 dark:hover:text-blue-400 transition-colors ${FOCUS_RING}`;

/** A tag's outline: the accent for the owner's own (`you`, `your wifi`), muted for the rest. */
export function tagClass(tag: Tag | 'automated' | 'blocked'): string {
  const tone =
    tag === 'you' || tag === 'your wifi'
      ? 'border-blue-600 text-blue-600 dark:border-blue-400 dark:text-blue-400'
      : 'border-gray-200 text-gray-500 dark:border-zinc-800 dark:text-zinc-400';
  return `shrink-0 whitespace-nowrap rounded-full border px-2 text-xs leading-[18px] ${tone}`;
}

/**
 * A link inside running text: 44 px tall for a thumb without pushing the
 * lines around it apart.
 */
const INLINE_LINK = `inline-block -my-[13px] py-[13px] underline underline-offset-3 hover:text-blue-600 dark:hover:text-blue-400 transition-colors ${FOCUS_RING}`;

/** Joins the parts of a line with ` · `. */
function dotted(parts: readonly React.ReactNode[]): React.ReactNode {
  return parts.map((part, i) => (
    // By position: the parts never move within one render.
    <Fragment key={i}>
      {i > 0 && ' · '}
      {part}
    </Fragment>
  ));
}

/**
 * The line under the range picker: the readers counted, the quick looks (a
 * link to their list, `quickHref`), then who the numbers leave out: the
 * owner's own visitors, automated ones and ids not labelled yet. Then the
 * switch that brings the owner's own visitors in (`href` toggles `me`,
 * keeping the range and group); no switch when none of the visitors were his.
 */
export function LeftOut({
  readers,
  left,
  mine,
  href,
  quickHref,
}: {
  readers: number;
  left: View['left'];
  mine: boolean;
  href: string;
  quickHref: string;
}) {
  const yours =
    left.mine > 0
      ? counted(left.mine, 'visitor that was you', 'visitors that were you')
      : null;
  const parts: React.ReactNode[] = [counted(readers, 'reader')];
  if (left.quick > 0) {
    parts.push(
      <Link href={quickHref} prefetch={false} className={INLINE_LINK}>
        {counted(left.quick, 'quick look')}
      </Link>
    );
  }
  if (mine && yours) parts.push(`including ${yours}`);
  const out: React.ReactNode[] = [];
  if (yours && !mine) out.push(yours);
  if (left.automated > 0) out.push(`${formatCount(left.automated)} automated`);
  if (left.unlabelled > 0) out.push(`${formatCount(left.unlabelled)} not labelled yet`);
  if (out.length > 0) parts.push(<>left out: {dotted(out)}</>);
  else if (!(mine && yours)) parts.push('nothing left out.');
  const words = dotted(parts);
  return (
    <p
      className={`mt-1 mb-1 flex flex-wrap items-center justify-between gap-x-4 text-[13px] ${MUTED}`}
    >
      <span className="py-3">{words}</span>
      {yours && (
        <Link
          href={href}
          prefetch={false}
          role="switch"
          aria-checked={mine}
          className={`whitespace-nowrap ${LINE_LINK}`}
        >
          {mine ? 'leave mine out' : 'include mine'}
        </Link>
      )}
    </p>
  );
}

/** The visitors list's `?seen=` lists: who is on each, and what the list is called. */
export const SEEN_LISTS: Record<
  VisitorSeen,
  { label: string; has: (v: Visitor) => boolean }
> = {
  server: { label: 'readers the server saw', has: (v) => v.serverViews > 0 },
  script: { label: 'readers the script reported', has: (v) => v.script === 'ran' },
  blocked: {
    label: 'readers who blocked the script',
    has: (v) => v.script === 'blocked',
  },
};

/**
 * The readers the `?seen=` lists and their counts compare: those seen since
 * the server began counting, so a range that starts before it never sets a
 * month of the script's readers against a day of the server's. All of them
 * when the server saw none.
 */
export function seenSince(
  rows: readonly Visitor[],
  since: ServerSince | null
): readonly Visitor[] {
  if (!since) return rows;
  const at = Date.parse(since.at);
  return rows.filter((v) => Date.parse(v.lastSeen) >= at);
}

/** `since 19 dec` when the range starts before the server counted, else null. */
export function sinceWords(since: ServerSince | null): string | null {
  return since?.clips ? `since ${dayWords(since.at)}` : null;
}

/**
 * `server saw N readers · script reported M · K blocked it` over the counted
 * readers seen since the server began counting (`since: ` first when the range
 * starts earlier), each part opening its list (`href` gets `&seen=<list>`).
 * Nothing before the server counted anyone: a script-only count says nothing new.
 */
export function SeenLine({
  rows,
  since,
  href,
}: {
  rows: readonly Visitor[];
  since: ServerSince | null;
  href: string;
}) {
  const compared = seenSince(rows, since);
  const n = (seen: VisitorSeen) => compared.filter(SEEN_LISTS[seen].has).length;
  const server = n('server');
  if (server === 0) return null;
  const parts: [VisitorSeen, string][] = [
    ['server', `server saw ${counted(server, 'reader')}`],
    ['script', `script reported ${formatCount(n('script'))}`],
    ['blocked', `${formatCount(n('blocked'))} blocked it`],
  ];
  const from = sinceWords(since);
  return (
    <p className={`-mt-1 mb-1 text-[13px] ${MUTED}`}>
      {from && `${from}: `}
      {parts.map(([seen, words], i) => (
        <Fragment key={seen}>
          {i > 0 && ' · '}
          <Link href={`${href}&seen=${seen}`} prefetch={false} className={LINE_LINK}>
            {words}
          </Link>
        </Fragment>
      ))}
    </p>
  );
}

/**
 * The page a visitor read most: with `end`, the longest of the pages they
 * finished; else the one with the most seconds; else the first page viewed in
 * the section they came for. Null when they viewed nothing.
 */
function readPath(v: Visitor): string | null {
  const candidates =
    v.depth === 'end' ? v.reading.filter((r) => depthOf([r]) === 'end') : v.reading;
  const longest = candidates
    .filter((r) => r.seconds > 0)
    .sort((a, b) => b.seconds - a.seconds)[0];
  if (longest) return longest.path;
  return v.paths.filter((p) => sectionOf(p) === v.reads).sort()[0] ?? v.paths[0] ?? null;
}

/** The muted line under a visitor's title: network, where from, how much, what. */
function aboutWords(v: Visitor, titles: Map<string, string>): string {
  const network = v.network
    ? v.network.kind === 'vpn'
      ? v.network.name
      : `${v.network.name} · ${networkKindWords(v.network.kind)}`
    : 'network unknown';
  const parts = [
    network,
    v.sourceSite,
    counted(v.sessions, 'visit'),
    counted(v.views, 'page'),
  ];
  const path = readPath(v);
  if (path) {
    parts.push(`read ${titleOf(titles, path)}${v.depth === 'end' ? ' to the end' : ''}`);
  }
  return parts.join(' · ');
}

/** `device · place`: what a visitor is called on their row and their page. */
export function visitorTitle(v: Visitor, homeCountry: string | null): string {
  return `${deviceWords(v)} · ${placeWords(v, homeCountry)}`;
}

/**
 * Visitors as rows, each a link to the visitor's page carrying `query` (the
 * current `?range=…&me=1`, or `''`). Places name the country only when it is
 * not the one most rows share.
 */
export function VisitorRows({
  rows,
  titles,
  now,
  query,
}: {
  rows: readonly Visitor[];
  titles: Map<string, string>;
  now: string;
  query: string;
}) {
  const home = homeCountryOf(rows);
  return (
    <ol className="divide-y divide-gray-100 dark:divide-zinc-800">
      {rows.map((v) => {
        const tag = tagOf(v);
        return (
          <li key={v.id}>
            <Link
              href={`/dashboard/analytics/visitors/${encodeURIComponent(v.id)}${query}`}
              prefetch={false}
              className={`group block min-h-11 py-2.5 ${FOCUS_RING}`}
            >
              <span className={`block text-xs ${MUTED}`}>{visitorName(v.id)}</span>
              <span className="flex items-center gap-2">
                <span className="min-w-0 truncate text-sm text-gray-900 group-hover:text-blue-600 dark:text-zinc-100 dark:group-hover:text-blue-400 transition-colors">
                  {visitorTitle(v, home)}
                </span>
                {tag && <span className={tagClass(tag)}>{tag}</span>}
                {v.script === 'blocked' && (
                  <span className={tagClass('blocked')}>blocked</span>
                )}
                <span
                  className={`ml-auto shrink-0 whitespace-nowrap pl-1 text-xs tabular-nums ${MUTED}`}
                >
                  {whenWords(v.lastSeen, now)}
                </span>
              </span>
              <span
                className={`mt-0.5 line-clamp-2 text-[13px] leading-snug lg:line-clamp-1 ${MUTED}`}
              >
                {aboutWords(v, titles)}
              </span>
            </Link>
          </li>
        );
      })}
    </ol>
  );
}
