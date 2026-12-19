// /dashboard/analytics: who visited, what they read, where they came from and
// how they moved through the site, as a dashboard of cards from PostHog's
// numbers. The census of visitors says who is the owner and who is automated,
// so every card can leave them out. The cards start beside it, leaving out
// only what PostHog's stored labels say; when the census labels anyone the
// stored copy does not know yet, the cards ask again without them. Each card
// asks PostHog on its own, so one failed query costs one card. The heading
// and range picker are sent at once; each card streams in as its answer lands.
import { Suspense } from 'react';
import { headers } from 'next/headers';
import { requireDashboardSession } from '@/lib/dashboard/session';
import { pageTitles, sitePages } from '@/lib/dashboard/page-titles';
import { posthogQueryEnv } from '@/lib/env';
import { analyticsRangeSchema, includeMineSchema } from '@/lib/validation';
import {
  POSTHOG_APP_URL,
  type Audience,
  fetchFlow,
  fetchLive,
  fetchOverview,
  fetchPages,
  fetchProblems,
  fetchSources,
} from '@/lib/posthog/query';
import { audienceOf, saveLabels, takeCensus } from '@/lib/visitors/census';
import { recordOwnerAddress } from '@/lib/visitors/owner';
import {
  AnalyticsReport,
  NotConnected,
  type CardAnswers,
  type Settled,
} from '@/components/dashboard/analytics/report';
import { RangePicker } from '@/components/dashboard/analytics/range-picker';

// Numbers are read fresh on every visit, and the nonce CSP needs a per-request render.
export const dynamic = 'force-dynamic';

// The census (up to 40 s: two 20 s queries in a row), network lookups (up to
// 8 s) and the cards asked again (up to 10 s) run one after another in the
// worst case, before the stream ends.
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
 * Renders nothing once the census's labels are saved: it keeps the response
 * open until then without holding back any card.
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
  // Before the census, so a line the owner is on for the first time counts
  // on this very load.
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

  const cards = (audience: Audience): CardAnswers => ({
    overview: settle(fetchOverview(env, range, audience)),
    live: settle(fetchLive(env, audience)),
    sources: settle(fetchSources(env, range, audience)),
    pages: settle(fetchPages(env, range, audience)),
    flow: settle(fetchFlow(env, range, audience)),
    problems: settle(fetchProblems(env, range, audience)),
  });
  // Shown as each lands; left running when the census makes it stale.
  const early = cards(audienceOf(null, mine));
  // sitePages never rejects: null when the content cannot be read.
  const census = settle(sitePages().then((paths) => takeCensus(env, range, paths)));
  const standing = census.then((result) => {
    const audience = audienceOf(
      result.status === 'fulfilled' ? result.value : null,
      mine
    );
    return audience.pending.length > 0 ? cards(audience) : early;
  });
  const final: CardAnswers = {
    overview: standing.then((answers) => answers.overview),
    live: standing.then((answers) => answers.live),
    sources: standing.then((answers) => answers.sources),
    pages: standing.then((answers) => answers.pages),
    flow: standing.then((answers) => answers.flow),
    problems: standing.then((answers) => answers.problems),
  };
  void census.then((result) => logFailure('visitors', result));
  for (const [card, answer] of Object.entries(final)) {
    void answer.then((result) => logFailure(card, result));
  }
  // Beside the cards: the page is right without it, and it never throws.
  const saving = census.then(
    (result) => result.status === 'fulfilled' && saveLabels(result.value)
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
        data={{ early, final, census, titles: pageTitles() }}
        posthogUrl={`${POSTHOG_APP_URL}/project/${env.projectId}/web`}
      />
      <Suspense fallback={null}>
        <LabelsSaved saving={saving} />
      </Suspense>
    </div>
  );
}
