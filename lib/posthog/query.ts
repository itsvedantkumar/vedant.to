// Server-only reader for the analytics page: runs fixed HogQL queries against
// the PostHog query API (POST /api/projects/:id/query/) with a personal API key
// from lib/env.ts. The SQL is a set of templates; the only variable is the day
// count, checked to be 7, 30 or 90 and written in as a number.
import { z } from 'zod';
import { SITE_HOST } from '@/lib/constants';
import type { AnalyticsRange } from '@/lib/validation';

export type PostHogQueryEnv = { key: string; projectId: string };

/** PostHog Cloud US, where the project lives (instrumentation-client.ts `ui_host`). */
export const POSTHOG_APP_URL = 'https://us.posthog.com';

const TIMEOUT_MS = 10_000;

/** A query PostHog refused or answered oddly. Carries the status only: never the key or the body. */
export class PostHogQueryError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`PostHog query failed with HTTP ${status}`);
    this.status = status;
    this.name = 'PostHogQueryError';
  }
}

const responseSchema = z.object({ results: z.array(z.array(z.unknown())) });

/** Runs one HogQL query and returns its rows. */
export async function runHogQL(env: PostHogQueryEnv, sql: string): Promise<unknown[][]> {
  const res = await fetch(`${POSTHOG_APP_URL}/api/projects/${env.projectId}/query/`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.key}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query: { kind: 'HogQLQuery', query: sql } }),
    cache: 'no-store',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new PostHogQueryError(res.status);
  const parsed = responseSchema.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw new PostHogQueryError(res.status);
  return parsed.data.results;
}

// --- SQL templates -------------------------------------------------------------

export type Days = 7 | 30 | 90;

export const RANGE_DAYS: Record<AnalyticsRange, Days> = { '7d': 7, '30d': 30, '90d': 90 };

/** `timestamp >= now() - INTERVAL n DAY`, after checking `n` is one of the three ranges. */
function since(days: Days, multiple = 1): string {
  if (days !== 7 && days !== 30 && days !== 90) {
    throw new RangeError('analytics range must be 7, 30 or 90 days');
  }
  return `timestamp >= now() - INTERVAL ${days * multiple} DAY`;
}

/** Visitors and page views in this period, then the same for the period before. */
export function totalsSql(days: Days): string {
  const current = since(days);
  return `SELECT
  uniqIf(distinct_id, ${current}),
  countIf(${current}),
  uniqIf(distinct_id, NOT (${current})),
  countIf(NOT (${current}))
FROM events
WHERE event = '$pageview' AND ${since(days, 2)}`;
}

/** Per day, in the project's timezone; `today` (same timezone) anchors the strip's end. */
export function perDaySql(days: Days): string {
  return `SELECT toDate(timestamp) AS day, uniq(distinct_id) AS visitors, toDate(now()) AS today
FROM events
WHERE event = '$pageview' AND ${since(days)}
GROUP BY day
ORDER BY day`;
}

export function pagesSql(days: Days): string {
  return `SELECT properties.$pathname AS path, uniq(distinct_id) AS visitors
FROM events
WHERE event = '$pageview' AND ${since(days)} AND properties.$pathname IS NOT NULL
GROUP BY path
ORDER BY visitors DESC
LIMIT 10`;
}

/**
 * Average furthest scroll per page, 0 to 1. posthog-js reports it for the page
 * just left on the next `$pageview` (in-app navigation) or on `$pageleave`.
 */
export function readDepthSql(days: Days): string {
  return `SELECT properties.$prev_pageview_pathname AS path,
  avg(toFloat(properties.$prev_pageview_max_scroll_percentage)) AS depth
FROM events
WHERE event IN ('$pageview', '$pageleave') AND ${since(days)}
  AND properties.$prev_pageview_pathname IS NOT NULL
  AND properties.$prev_pageview_max_scroll_percentage IS NOT NULL
GROUP BY path
ORDER BY count() DESC
LIMIT 1000`;
}

/** SITE_HOST comes from site.config.mjs; quotes are escaped all the same. */
const SITE_HOST_SQL = `'${SITE_HOST.replace(/[\\']/g, '\\$&')}'`;

export function sourcesSql(days: Days): string {
  const source = `coalesce(properties.$referring_domain, '$direct')`;
  return `SELECT ${source} AS source, uniq(distinct_id) AS visitors
FROM events
WHERE event = '$pageview' AND ${since(days)} AND ${source} != ${SITE_HOST_SQL}
GROUP BY source
ORDER BY visitors DESC
LIMIT 8`;
}

export function countriesSql(days: Days): string {
  return `SELECT properties.$geoip_country_name AS country, uniq(distinct_id) AS visitors
FROM events
WHERE event = '$pageview' AND ${since(days)}
GROUP BY country
ORDER BY visitors DESC
LIMIT 8`;
}

export function devicesSql(days: Days): string {
  return `SELECT properties.$device_type AS device, uniq(distinct_id) AS visitors
FROM events
WHERE event = '$pageview' AND ${since(days)}
GROUP BY device
ORDER BY visitors DESC`;
}

export function problemsSql(days: Days): string {
  return `SELECT
  countIf(event = '$exception'),
  countIf(event = '$rageclick'),
  countIf(event = '$dead_click')
FROM events
WHERE event IN ('$exception', '$rageclick', '$dead_click') AND ${since(days)}`;
}

// --- rows to plain values ------------------------------------------------------

const num = (value: unknown): number => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};

export type Totals = {
  visitors: number;
  views: number;
  prevVisitors: number;
  prevViews: number;
};

export function mapTotals(rows: unknown[][]): Totals {
  const [visitors, views, prevVisitors, prevViews] = rows[0] ?? [];
  return {
    visitors: num(visitors),
    views: num(views),
    prevVisitors: num(prevVisitors),
    prevViews: num(prevViews),
  };
}

export type DayCount = { day: string; visitors: number };

const DAY_MS = 86_400_000;

/**
 * Every day of the period, oldest first, ending today: the window reaches back
 * `days` × 24 hours, so it touches `days + 1` dates. Days without a row are 0,
 * so quiet days at either end still show. No rows at all means no visitors.
 */
export function mapPerDay(rows: unknown[][], days: Days): DayCount[] {
  if (rows.length === 0) return [];
  const counts = new Map(rows.map(([day, visitors]) => [String(day), num(visitors)]));
  const today = Date.parse(String(rows[0][2]));
  const out: DayCount[] = [];
  for (let t = today - days * DAY_MS; t <= today; t += DAY_MS) {
    const day = new Date(t).toISOString().slice(0, 10);
    out.push({ day, visitors: counts.get(day) ?? 0 });
  }
  return out;
}

export type PageRow = { path: string; visitors: number; depth: number | null };

/** Top pages with their average read depth as a whole percentage, null when unknown. */
export function mapPages(pages: unknown[][], depths: unknown[][] | null): PageRow[] {
  const depthByPath = new Map(
    (depths ?? []).map(([path, depth]) => [String(path), num(depth)])
  );
  return pages.map(([path, visitors]) => {
    const depth = depthByPath.get(String(path));
    return {
      path: String(path),
      visitors: num(visitors),
      depth: depth === undefined ? null : Math.round(depth * 100),
    };
  });
}

export type LabelCount = { label: string; visitors: number };

export function mapSources(rows: unknown[][]): LabelCount[] {
  return rows.map(([source, visitors]) => ({
    label: source === '$direct' ? 'direct or apps' : String(source),
    visitors: num(visitors),
  }));
}

export function mapCountries(rows: unknown[][]): LabelCount[] {
  return rows.map(([country, visitors]) => ({
    label: country ? String(country) : 'unknown',
    visitors: num(visitors),
  }));
}

const DEVICE_NAMES: Record<string, string> = {
  Desktop: 'computer',
  Mobile: 'phone',
  Tablet: 'tablet',
};

export type DeviceShare = { label: string; share: number };

/** Shares by plain name; every unknown device type counts once, as `other`. */
export function mapDevices(rows: unknown[][]): DeviceShare[] {
  const byLabel = new Map<string, number>();
  let total = 0;
  for (const [device, visitors] of rows) {
    const label = DEVICE_NAMES[String(device)] ?? 'other';
    byLabel.set(label, (byLabel.get(label) ?? 0) + num(visitors));
    total += num(visitors);
  }
  if (total === 0) return [];
  return [...byLabel].map(([label, visitors]) => ({
    label,
    share: Math.round((visitors / total) * 100),
  }));
}

export type Problems = { errors: number; rageClicks: number; deadClicks: number };

export function mapProblems(rows: unknown[][]): Problems {
  const [errors, rageClicks, deadClicks] = rows[0] ?? [];
  return {
    errors: num(errors),
    rageClicks: num(rageClicks),
    deadClicks: num(deadClicks),
  };
}

/** One sentence comparing visitors in this period with the period before. */
export function describeChange(current: number, previous: number, days: Days): string {
  const before = `the ${days} days before`;
  if (previous === 0) {
    return current === 0
      ? `nobody visited in ${before} either.`
      : `nobody visited in ${before}.`;
  }
  if (current === previous) return `that’s the same as ${before}.`;
  const pct = Math.round((Math.abs(current - previous) / previous) * 100);
  if (pct === 0) return `that’s about the same as ${before}.`;
  return `that’s ${pct}% ${current > previous ? 'more' : 'fewer'} than ${before}.`;
}

// --- one call per page section -------------------------------------------------

export async function fetchTotals(env: PostHogQueryEnv, days: Days): Promise<Totals> {
  return mapTotals(await runHogQL(env, totalsSql(days)));
}

export async function fetchPerDay(env: PostHogQueryEnv, days: Days): Promise<DayCount[]> {
  return mapPerDay(await runHogQL(env, perDaySql(days)), days);
}

/** Top pages; read depth is extra, so its failure leaves the pages without it. */
export async function fetchPages(env: PostHogQueryEnv, days: Days): Promise<PageRow[]> {
  const [pages, depths] = await Promise.allSettled([
    runHogQL(env, pagesSql(days)),
    runHogQL(env, readDepthSql(days)),
  ]);
  if (pages.status === 'rejected') throw pages.reason;
  return mapPages(pages.value, depths.status === 'fulfilled' ? depths.value : null);
}

export async function fetchSources(
  env: PostHogQueryEnv,
  days: Days
): Promise<LabelCount[]> {
  return mapSources(await runHogQL(env, sourcesSql(days)));
}

export async function fetchCountries(
  env: PostHogQueryEnv,
  days: Days
): Promise<LabelCount[]> {
  return mapCountries(await runHogQL(env, countriesSql(days)));
}

export async function fetchDevices(
  env: PostHogQueryEnv,
  days: Days
): Promise<DeviceShare[]> {
  return mapDevices(await runHogQL(env, devicesSql(days)));
}

export async function fetchProblems(env: PostHogQueryEnv, days: Days): Promise<Problems> {
  return mapProblems(await runHogQL(env, problemsSql(days)));
}
