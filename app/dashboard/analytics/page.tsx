// /dashboard/analytics: who visited, what they read, where they came from and
// how they moved through the site, as a dashboard of cards from PostHog's
// numbers. The census of visitors says who is the owner and who is automated,
// so every card can leave them out. The cards start beside it, leaving out
// only what PostHog's stored labels say; when the census labels anyone the
// stored copy does not know yet, the cards ask again without them. Each card
// asks PostHog on its own, so one failed query costs one card.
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
import {
  audienceOf,
  saveLabels,
  takeCensus,
  type Census,
  type Visitor,
} from '@/lib/visitors/census';
import { recordOwnerAddress } from '@/lib/visitors/owner';
import {
  AnalyticsReport,
  NotConnected,
  type ReportData,
} from '@/components/dashboard/analytics/report';
import { RangePicker } from '@/components/dashboard/analytics/range-picker';

// Numbers are read fresh on every visit, and the nonce CSP needs a per-request render.
export const dynamic = 'force-dynamic';

// The census (up to 10 s), network lookups (up to 8 s) and the cards asked
// again (up to 10 s) run one after another in the worst case.
export const maxDuration = 60;

export const metadata = { title: 'analytics' };

/** Logs a failed card by name and error type only: never the key or a response body. */
function logFailures(results: Record<string, PromiseSettledResult<unknown>>): void {
  for (const [card, result] of Object.entries(results)) {
    if (result.status === 'fulfilled') continue;
    const reason: unknown = result.reason;
    const detail =
      reason instanceof Error ? `${reason.name}: ${reason.message}` : 'unknown';
    console.error(`analytics: ${card} failed (${detail})`);
  }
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

  const cards = (audience: Audience) =>
    Promise.allSettled([
      fetchOverview(env, range, audience),
      fetchLive(env, audience),
      fetchSources(env, range, audience),
      fetchPages(env, range, audience),
      fetchFlow(env, range, audience),
      fetchProblems(env, range, audience),
    ]);
  // Never rejects (allSettled): left running when the census makes it stale.
  const early = cards(audienceOf(null, mine));
  // Never rejects: null when the content cannot be read.
  const sitePaths = sitePages();

  let census: Census | null = null;
  let visitors: PromiseSettledResult<Visitor[]>;
  try {
    census = await takeCensus(env, range, await sitePaths);
    visitors = { status: 'fulfilled', value: census.visitors };
  } catch (reason) {
    visitors = { status: 'rejected', reason };
  }
  const audience = audienceOf(census, mine);

  const [[overview, live, sources, pages, flow, problems], titles] = await Promise.all([
    audience.pending.length > 0 ? cards(audience) : early,
    pageTitles(),
    // Beside the cards: the page is right without it, and it never throws.
    census && saveLabels(census),
  ]);
  const data: ReportData = { overview, live, sources, pages, flow, problems, visitors };
  logFailures(data);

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
        now={census?.now ?? new Date().toISOString()}
        serverSince={census?.serverSince ?? null}
        titles={titles}
        posthogUrl={`${POSTHOG_APP_URL}/project/${env.projectId}/web`}
      />
    </div>
  );
}
