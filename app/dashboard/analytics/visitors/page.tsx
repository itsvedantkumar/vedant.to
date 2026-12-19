// /dashboard/analytics/visitors: everyone who came in the range, newest first,
// a group at a time when one is picked on the analytics page, and only the
// readers the server saw, the script reported or who blocked it with `seen`
// (from the analytics page's reconciliation line). The owner's own
// visitors are left out unless `me=1`; automated ones always are. Worked out
// from PostHog on every load (lib/visitors/census.ts), with the labels written
// back before the page answers.
import Link from 'next/link';
import { headers } from 'next/headers';
import { requireDashboardSession } from '@/lib/dashboard/session';
import { pageTitles, sitePages } from '@/lib/dashboard/page-titles';
import { posthogQueryEnv } from '@/lib/env';
import { formatCount } from '@/lib/posthog/format';
import { saveLabels, takeCensus, type Census } from '@/lib/visitors/census';
import { groupLabel, viewOf } from '@/lib/visitors/labels';
import { recordOwnerAddress } from '@/lib/visitors/owner';
import {
  analyticsRangeSchema,
  includeMineSchema,
  visitorGroupSchema,
  visitorSeenSchema,
} from '@/lib/validation';
import { Card, NotConnected } from '@/components/dashboard/analytics/report';
import { RangePicker } from '@/components/dashboard/analytics/range-picker';
import { Empty, Failed, MUTED } from '@/components/dashboard/analytics/ui';
import {
  LINE_LINK,
  LeftOut,
  SEEN_LISTS,
  VisitorRows,
  counted,
  seenSince,
  sinceWords,
} from '@/components/dashboard/analytics/visitors';

// Read fresh on every visit, and the nonce CSP needs a per-request render.
export const dynamic = 'force-dynamic';
// The census (up to 10 s), network lookups (up to 8 s) and the label save.
export const maxDuration = 60;

export const metadata = { title: 'visitors' };

const PATH = '/dashboard/analytics/visitors';
const SHOWN_MAX = 200;

export default async function VisitorsPage({
  searchParams,
}: {
  searchParams: Promise<{
    range?: string | string[];
    me?: string | string[];
    group?: string | string[];
    seen?: string | string[];
  }>;
}) {
  await requireDashboardSession(PATH);
  // Before the census, so a line the owner is on for the first time counts
  // on this very load.
  await recordOwnerAddress({ headers: await headers() });
  const params = await searchParams;
  const range = analyticsRangeSchema.parse(params.range);
  const mine = includeMineSchema.parse(params.me);
  const group = visitorGroupSchema.parse(params.group);
  const seen = visitorSeenSchema.parse(params.seen);
  // The group and the list, kept across the range picker and the switch.
  const narrow = `${group ? `&group=${group.dim}:${group.value}` : ''}${seen ? `&seen=${seen}` : ''}`;
  const me = mine ? '&me=1' : '';

  const header = (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h1 className="font-medium text-2xl tracking-tight">visitors</h1>
      <RangePicker current={range} extra={`${me}${narrow}`} />
    </div>
  );
  const env = posthogQueryEnv();
  if (!env) {
    return (
      <div data-wide>
        {header}
        <NotConnected />
      </div>
    );
  }

  let census: Census;
  try {
    census = await takeCensus(env, range, await sitePages());
  } catch (err) {
    const detail = err instanceof Error ? `${err.name}: ${err.message}` : 'unknown';
    console.error(`analytics: visitors failed (${detail})`);
    return (
      <div data-wide>
        {header}
        <div className="mt-6">
          <Failed />
        </div>
      </div>
    );
  }
  const [titles] = await Promise.all([pageTitles(), saveLabels(census)]);
  const view = viewOf(census.visitors, { mine, group });
  // A list compares only readers seen since the server began counting, as the
  // analytics page's reconciliation line does.
  const rows = seen
    ? seenSince(view.rows, census.serverSince).filter(SEEN_LISTS[seen].has)
    : view.rows;
  const shown = rows.slice(0, SHOWN_MAX);
  const since = sinceWords(census.serverSince);
  const showing = [
    group && groupLabel(group.dim, group.value),
    seen && (since ? `${SEEN_LISTS[seen].label} ${since}` : SEEN_LISTS[seen].label),
  ].filter(Boolean);

  return (
    <div data-wide>
      {header}
      <LeftOut
        left={view.left}
        mine={mine}
        href={`${PATH}?range=${range}${mine ? '' : '&me=1'}${narrow}`}
      />
      <p
        className={`mb-3 flex flex-wrap items-center gap-x-1 text-sm ${narrow ? 'min-h-11' : 'pt-1'} ${MUTED}`}
      >
        <span>
          showing{' '}
          <span className="font-medium text-gray-900 dark:text-zinc-100">
            {showing.length > 0 ? showing.join(', ') : 'everyone'}
          </span>
          {` · ${counted(rows.length, 'visitor')}`}
          {narrow && ' ·'}
        </span>
        {narrow && (
          <>
            {' '}
            <Link
              href={`${PATH}?range=${range}${me}`}
              prefetch={false}
              className={LINE_LINK}
            >
              show everyone
            </Link>
          </>
        )}
      </p>
      <Card title="who came" span={12} hideTitle>
        {shown.length === 0 ? (
          <Empty />
        ) : (
          <VisitorRows
            rows={shown}
            titles={titles}
            now={census.now}
            query={`?range=${range}${me}`}
          />
        )}
      </Card>
      {rows.length > SHOWN_MAX && (
        <p className={`mt-3 text-sm ${MUTED}`}>
          showing the latest {formatCount(SHOWN_MAX)}.
        </p>
      )}
    </div>
  );
}
