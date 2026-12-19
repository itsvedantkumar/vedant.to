// /dashboard/analytics: who visited, what they read, where they came from and
// how they moved through the site, as a dashboard of cards from PostHog's
// numbers. Who counts was decided once at each visit (`visitor_kind`,
// lib/visitors/stamp.ts): the cards count readers, the owner's own visitors
// only with `?me=1`. One read of the visitors feeds ten cards; the right now,
// flow and problems cards each ask PostHog on their own beside it, so one
// failed query costs only the cards that need it. The heading and range picker
// are sent at once; each card streams in as its answer lands.
import { Suspense } from 'react';
import { headers } from 'next/headers';
import { requireDashboardSession } from '@/lib/dashboard/session';
import { pageTitles } from '@/lib/dashboard/page-titles';
import { posthogQueryEnv } from '@/lib/env';
import { analyticsRangeSchema, includeMineSchema } from '@/lib/validation';
import {
  POSTHOG_APP_URL,
  fetchFlow,
  fetchLive,
  fetchProblems,
} from '@/lib/posthog/query';
import { saveGroups } from '@/lib/visitors/groups';
import { recordOwnerAddress } from '@/lib/visitors/owner';
import { readVisitors } from '@/lib/visitors/read';
import {
  AnalyticsReport,
  NotConnected,
  type ReportData,
  type Settled,
} from '@/components/dashboard/analytics/report';
import { RangePicker } from '@/components/dashboard/analytics/range-picker';

// Numbers are read fresh on every visit, and the nonce CSP needs a per-request render.
export const dynamic = 'force-dynamic';

// The read of the visitors (up to 20 s), then the groups' save (up to 5 s),
// before the stream ends.
export const maxDuration = 60;

export const metadata = { title: 'analytics' };

/** Logs a failed card by name and error type only: never the key or a response body. */
function logFailure(card: string, result: PromiseSettledResult<unknown>): void {
  if (result.status === 'fulfilled') return;
  const reason: unknown = result.reason;
  const detail =
    reason instanceof Error ? `${reason.name}: ${reason.message}` : 'unknown';
  console.error(`analytics: ${card} failed (${detail})`);
}

/** A promise that never rejects: its outcome, either way. */
function settle<T>(promise: Promise<T>): Settled<T> {
  return promise.then(
    (value) => ({ status: 'fulfilled', value }),
    (reason: unknown) => ({ status: 'rejected', reason })
  );
}

/**
 * Renders nothing once the groups are saved: it keeps the response open until
 * then without holding back any card.
 */
async function LabelsSaved({ saving }: { saving: Promise<unknown> }) {
  await saving;
  return null;
}

export default async function AnalyticsPage({
  searchParams,
}: {
  searchParams: Promise<{ range?: string | string[]; me?: string | string[] }>;
}) {
  await requireDashboardSession('/dashboard/analytics');
  // Another browser on this address, on a home or office line, is tagged
  // `your wifi` at its visits.
  await recordOwnerAddress({ headers: await headers() });
  const params = await searchParams;
  const range = analyticsRangeSchema.parse(params.range);
  const mine = includeMineSchema.parse(params.me);
  const env = posthogQueryEnv();
  const heading = <h1 className="font-medium text-2xl tracking-tight">analytics</h1>;
  if (!env) {
    return (
      <>
        {heading}
        <NotConnected />
      </>
    );
  }

  const audience = { mine };
  // Six PostHog queries in all: three for the read, one for each other card.
  const data: ReportData = {
    read: settle(readVisitors(env, range)),
    live: settle(fetchLive(env, audience)),
    flow: settle(fetchFlow(env, range, audience)),
    problems: settle(fetchProblems(env, range, audience)),
    titles: pageTitles(),
  };
  const { read, live, flow, problems } = data;
  for (const [card, answer] of Object.entries({ visitors: read, live, flow, problems })) {
    void answer.then((result) => logFailure(card, result));
  }
  // Beside the cards: the page is right without it, and it never throws.
  const saving = read.then(
    (result) => result.status === 'fulfilled' && saveGroups(result.value)
  );

  // data-wide widens the dashboard layout's <main> to the card grid.
  return (
    <div data-wide>
      <div className="flex flex-wrap items-center justify-between gap-3">
        {heading}
        <RangePicker current={range} extra={mine ? '&me=1' : ''} />
      </div>
      <AnalyticsReport
        range={range}
        mine={mine}
        data={data}
        posthogUrl={`${POSTHOG_APP_URL}/project/${env.projectId}/web`}
      />
      <Suspense fallback={null}>
        <LabelsSaved saving={saving} />
      </Suspense>
    </div>
  );
}
