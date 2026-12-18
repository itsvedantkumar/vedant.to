// /dashboard/analytics: who visited, what they read, where they came from and
// how they moved through the site, as a dashboard of cards from PostHog's
// numbers. Each card asks PostHog on its own, so one failed query costs one card.
import { requireDashboardSession } from '@/lib/dashboard/session';
import { pageTitles } from '@/lib/dashboard/page-titles';
import { posthogQueryEnv } from '@/lib/env';
import { analyticsRangeSchema } from '@/lib/validation';
import {
  POSTHOG_APP_URL,
  fetchFlow,
  fetchLive,
  fetchNewReturning,
  fetchOverview,
  fetchPages,
  fetchPlaces,
  fetchProblems,
  fetchSources,
  fetchTech,
} from '@/lib/posthog/query';
import { AnalyticsReport, NotConnected } from '@/components/dashboard/analytics/report';
import { RangePicker } from '@/components/dashboard/analytics/range-picker';

// Numbers are read fresh on every visit, and the nonce CSP needs a per-request render.
export const dynamic = 'force-dynamic';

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
  searchParams: Promise<{ range?: string | string[] }>;
}) {
  await requireDashboardSession('/dashboard/analytics');
  const range = analyticsRangeSchema.parse((await searchParams).range);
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

  const [
    [overview, live, sources, pages, tech, places, newReturning, flow, problems],
    titles,
  ] = await Promise.all([
    Promise.allSettled([
      fetchOverview(env, range),
      fetchLive(env),
      fetchSources(env, range),
      fetchPages(env, range),
      fetchTech(env, range),
      fetchPlaces(env, range),
      fetchNewReturning(env, range),
      fetchFlow(env, range),
      fetchProblems(env, range),
    ]),
    pageTitles(),
  ]);
  const data = {
    overview,
    live,
    sources,
    pages,
    tech,
    places,
    newReturning,
    flow,
    problems,
  };
  logFailures(data);

  // data-wide widens the dashboard layout's <main> to the card grid.
  return (
    <div data-wide>
      <div className="flex flex-wrap items-center justify-between gap-3">
        {heading}
        <RangePicker current={range} />
      </div>
      <AnalyticsReport
        range={range}
        data={data}
        titles={titles}
        posthogUrl={`${POSTHOG_APP_URL}/project/${env.projectId}/web`}
      />
    </div>
  );
}
