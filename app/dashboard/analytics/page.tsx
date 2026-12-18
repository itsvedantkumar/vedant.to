// /dashboard/analytics: who read what, in plain words, from PostHog's numbers.
// Each section asks PostHog on its own, so one failed query costs one section.
import { requireDashboardSession } from '@/lib/dashboard/session';
import { posthogQueryEnv } from '@/lib/env';
import { analyticsRangeSchema } from '@/lib/validation';
import { getPublishedPosts } from '@/lib/posts';
import { getPublishedDailyEntries } from '@/lib/daily';
import { formatDate } from '@/lib/date';
import {
  POSTHOG_APP_URL,
  RANGE_DAYS,
  fetchCountries,
  fetchDevices,
  fetchPages,
  fetchPerDay,
  fetchProblems,
  fetchSources,
  fetchTotals,
} from '@/lib/posthog/query';
import {
  AnalyticsReport,
  NotConnected,
  RangePicker,
} from '@/components/dashboard/analytics/report';

// Numbers are read fresh on every visit, and the nonce CSP needs a per-request render.
export const dynamic = 'force-dynamic';

export const metadata = { title: 'analytics' };

/** Page path -> what a person would call it. A reader failure leaves the paths. */
async function pageTitles(): Promise<Map<string, string>> {
  const titles = new Map([['/', 'home page']]);
  try {
    const [posts, daily] = await Promise.all([
      getPublishedPosts(),
      getPublishedDailyEntries(),
    ]);
    for (const { slug, entry } of posts) titles.set(`/blog/${slug}`, entry.title);
    for (const { slug, entry } of daily) {
      titles.set(`/daily/${slug}`, `daily, ${formatDate(entry.date, 'long')}`);
    }
  } catch (err) {
    console.error('analytics: post titles unavailable:', err);
  }
  return titles;
}

/** Logs a failed section by name and error type only: never the key or a response body. */
function logFailures(results: Record<string, PromiseSettledResult<unknown>>): void {
  for (const [section, result] of Object.entries(results)) {
    if (result.status === 'fulfilled') continue;
    const reason: unknown = result.reason;
    const detail =
      reason instanceof Error ? `${reason.name}: ${reason.message}` : 'unknown';
    console.error(`analytics: ${section} failed (${detail})`);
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

  const days = RANGE_DAYS[range];
  const [[totals, perDay, pages, sources, countries, devices, problems], titles] =
    await Promise.all([
      Promise.allSettled([
        fetchTotals(env, days),
        fetchPerDay(env, days),
        fetchPages(env, days),
        fetchSources(env, days),
        fetchCountries(env, days),
        fetchDevices(env, days),
        fetchProblems(env, days),
      ]),
      pageTitles(),
    ]);
  const data = { totals, perDay, pages, sources, countries, devices, problems };
  logFailures(data);

  return (
    <>
      {heading}
      <RangePicker current={range} />
      <AnalyticsReport
        days={days}
        data={data}
        titles={titles}
        posthogUrl={`${POSTHOG_APP_URL}/project/${env.projectId}/web`}
      />
    </>
  );
}
