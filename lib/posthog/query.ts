// Server-only reader for the analytics dashboard: runs fixed HogQL queries
// against the PostHog query API (POST /api/projects/:id/query/) with a personal
// API key from lib/env.ts. The SQL is a set of templates; the only text that
// varies comes from WINDOWS, looked up by a range checked to be one of its keys,
// and from the audience's `mine` switch. Ids travel as query values, never as text.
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

/**
 * Runs one HogQL query and returns its rows. `values` fill the query's `{name}`
 * placeholders on PostHog's side, so nothing in them is ever read as SQL.
 * Gives up after `timeoutMs`.
 */
export async function runHogQL(
  env: PostHogQueryEnv,
  sql: string,
  values: Record<string, unknown> = {},
  timeoutMs = TIMEOUT_MS
): Promise<unknown[][]> {
  const res = await fetch(`${POSTHOG_APP_URL}/api/projects/${env.projectId}/query/`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.key}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query: { kind: 'HogQLQuery', query: sql, values } }),
    cache: 'no-store',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new PostHogQueryError(res.status);
  const parsed = responseSchema.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw new PostHogQueryError(res.status);
  return parsed.data.results;
}

// --- SQL templates -------------------------------------------------------------

export type Unit = 'hour' | 'day' | 'week';

export type Window = { start: string; length: string; unit: Unit; days: number };

/**
 * Each range's window: where it starts, how long it is (the period before is
 * the same length, ending this long ago, so today compares with yesterday up to
 * this time of day) and the chart's bucket.
 */
const WINDOWS: Record<AnalyticsRange, Window> = {
  today: {
    start: 'toStartOfDay(now())',
    length: 'INTERVAL 1 DAY',
    unit: 'hour',
    days: 1,
  },
  '7d': {
    start: 'now() - INTERVAL 7 DAY',
    length: 'INTERVAL 7 DAY',
    unit: 'day',
    days: 7,
  },
  '30d': {
    start: 'now() - INTERVAL 30 DAY',
    length: 'INTERVAL 30 DAY',
    unit: 'day',
    days: 30,
  },
  '90d': {
    start: 'now() - INTERVAL 90 DAY',
    length: 'INTERVAL 90 DAY',
    unit: 'day',
    days: 90,
  },
  '12m': {
    start: 'now() - INTERVAL 365 DAY',
    length: 'INTERVAL 365 DAY',
    unit: 'week',
    days: 365,
  },
};

export function windowOf(range: AnalyticsRange): Window {
  if (!Object.hasOwn(WINDOWS, range)) {
    throw new RangeError('analytics range must be today, 7d, 30d, 90d or 12m');
  }
  return WINDOWS[range];
}

/**
 * Filters for a time column: this period (`cur`), the one before (`prev`),
 * either (`both`), and the bucket a row falls in, counted from its own
 * period's start so both periods line up on the same x.
 */
function fragments(range: AnalyticsRange, col: string) {
  const { start, length, unit } = windowOf(range);
  const cur = `${col} >= ${start}`;
  const prev = `(${col} >= ${start} - ${length} AND ${col} < now() - ${length})`;
  const bucket =
    unit === 'hour'
      ? `toHour(${col})`
      : `dateDiff('${unit}', toDate(if(${cur}, ${start}, ${start} - ${length})), toDate(${col}))`;
  return { start, cur, prev, both: `(${cur} OR ${prev})`, bucket };
}

const EVENTS = 'timestamp';
const SESSIONS = '$start_timestamp';

/** SITE_HOST comes from site.config.mjs; quotes are escaped all the same. */
const SITE_HOST_SQL = `'${SITE_HOST.replace(/[\\']/g, '\\$&')}'`;

/**
 * Whose visits a card counts. People the census labelled on an earlier load are
 * left out by their person properties (automated always, V's own unless `mine`);
 * `pending` are the ids labelled on this load whose properties PostHog does not
 * hold yet. They reach PostHog as the `{pending}` value only.
 */
export type Audience = { mine: boolean; pending: readonly string[] };

/** Appended to a WHERE whose table has a `distinct_id` column (events and sessions both do). */
const keep = ({ mine }: Audience): string =>
  ` AND distinct_id NOT IN (SELECT distinct_id FROM person_distinct_ids WHERE person.properties.visitor_kind = 'automated'${
    mine ? '' : ` OR person.properties.visitor_mine IN ('you', 'probably you')`
  }) AND distinct_id NOT IN {pending}`;

const audienceValues = (audience: Audience) => ({ pending: [...audience.pending] });

/** Visitors and page views in this period, then the same for the period before. */
export function totalsSql(range: AnalyticsRange, audience: Audience): string {
  const { cur, prev, both } = fragments(range, EVENTS);
  return `SELECT uniqIf(distinct_id, ${cur}), countIf(${cur}),
  uniqIf(distinct_id, ${prev}), countIf(${prev})
FROM events
WHERE event = '$pageview' AND ${both}${keep(audience)}`;
}

/** Visitors and page views per bucket of both periods; `today` and this hour anchor the labels. */
export function trendSql(range: AnalyticsRange, audience: Audience): string {
  const { cur, both, bucket } = fragments(range, EVENTS);
  return `SELECT if(${cur}, 1, 0) AS is_cur, ${bucket} AS i, uniq(distinct_id), count(), toDate(now()), toHour(now())
FROM events
WHERE event = '$pageview' AND ${both}${keep(audience)}
GROUP BY is_cur, i
ORDER BY is_cur, i
LIMIT 1000`;
}

/** Visits and their summed length per bucket of both periods. */
export function visitsSql(range: AnalyticsRange, audience: Audience): string {
  const { cur, both, bucket } = fragments(range, SESSIONS);
  return `SELECT if(${cur}, 1, 0) AS is_cur, ${bucket} AS i, count(), sum($session_duration), toDate(now()), toHour(now())
FROM sessions
WHERE ${both}${keep(audience)}
GROUP BY is_cur, i
ORDER BY is_cur, i
LIMIT 1000`;
}

/** Visits by PostHog's channel and the site they came from; never the site itself. */
export function sourcesSql(range: AnalyticsRange, audience: Audience): string {
  const { cur } = fragments(range, SESSIONS);
  return `SELECT $channel_type AS channel, coalesce($entry_referring_domain, '$direct') AS site, count() AS visits
FROM sessions
WHERE ${cur} AND site != ${SITE_HOST_SQL}${keep(audience)}
GROUP BY channel, site
ORDER BY visits DESC
LIMIT 200`;
}

export function pagesSql(range: AnalyticsRange, audience: Audience): string {
  const { cur } = fragments(range, EVENTS);
  return `SELECT properties.$pathname AS path, uniq(distinct_id) AS visitors
FROM events
WHERE event = '$pageview' AND ${cur} AND properties.$pathname IS NOT NULL${keep(audience)}
GROUP BY path
ORDER BY visitors DESC
LIMIT 8`;
}

/**
 * Average furthest scroll per page, 0 to 1. posthog-js reports it for the page
 * just left on the next `$pageview` (in-app navigation) or on `$pageleave`.
 */
export function readDepthSql(range: AnalyticsRange, audience: Audience): string {
  const { cur } = fragments(range, EVENTS);
  return `SELECT properties.$prev_pageview_pathname AS path,
  avg(toFloat(properties.$prev_pageview_max_scroll_percentage)) AS depth
FROM events
WHERE event IN ('$pageview', '$pageleave') AND ${cur}
  AND properties.$prev_pageview_pathname IS NOT NULL
  AND properties.$prev_pageview_max_scroll_percentage IS NOT NULL${keep(audience)}
GROUP BY path
ORDER BY count() DESC
LIMIT 1000`;
}

/**
 * Page errors, angry clicks and dead clicks. A dead click whose last page
 * change landed 0 to 100 ms before PostHog stamped it is the page answering
 * (a control that opens at once), not a dead one, so it is left out.
 */
export function problemsSql(range: AnalyticsRange, audience: Audience): string {
  const { cur } = fragments(range, EVENTS);
  return `SELECT
  countIf(event = '$exception'),
  countIf(event = '$rageclick'),
  countIf(event = '$dead_click' AND NOT ifNull(dateDiff('millisecond', properties.$dead_click_last_mutation_timestamp, properties.$dead_click_event_timestamp) BETWEEN 0 AND 100, false))
FROM events
WHERE event IN ('$exception', '$rageclick', '$dead_click') AND ${cur}${keep(audience)}`;
}

/** Each visit's source and first three pages (repeats of a page in a row folded), grouped. */
export function flowSql(range: AnalyticsRange, audience: Audience): string {
  const { cur } = fragments(range, EVENTS);
  return `SELECT src, p[1] AS p1, p[2] AS p2, p[3] AS p3, count() AS visits
FROM (
  SELECT properties.$session_id AS sid,
    arrayCompact(arrayMap(x -> x.2, arraySort(x -> x.1, groupArray((timestamp, properties.$pathname))))) AS p,
    argMin(coalesce(properties.$referring_domain, '$direct'), timestamp) AS src
  FROM events
  WHERE event = '$pageview' AND ${cur} AND properties.$session_id IS NOT NULL AND properties.$pathname IS NOT NULL${keep(audience)}
  GROUP BY sid
)
GROUP BY src, p1, p2, p3
ORDER BY visits DESC
LIMIT 2000`;
}

/** Every page view of the last 30 minutes: minutes ago, who, and where. */
export function liveSql(audience: Audience): string {
  return `SELECT dateDiff('minute', timestamp, now()) AS ago, distinct_id, properties.$pathname
FROM events
WHERE event = '$pageview' AND timestamp >= now() - INTERVAL 30 MINUTE${keep(audience)}
LIMIT 5000`;
}

// --- rows to plain values ------------------------------------------------------
// Labels come from visitors' browsers, so every tally is a Map, never an object.

const num = (value: unknown): number => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};

function add(counts: Map<string, number>, key: string, n: number): void {
  counts.set(key, (counts.get(key) ?? 0) + n);
}

export type LabelCount = { label: string; count: number };

/** Most first; equal counts keep the order they were first seen in. */
function ranked(counts: Map<string, number>, top = Infinity): LabelCount[] {
  return [...counts]
    .map(([label, count]) => ({ label, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, top);
}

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

export type MetricKey = 'visitors' | 'views' | 'visits' | 'seconds';
export type Metric = {
  key: MetricKey;
  total: number;
  before: number;
  now: number[];
  prev: number[];
};
/** `metrics` in MetricKey order. */
export type Overview = { unit: Unit; labels: string[]; metrics: Metric[] };

const DAY_MS = 86_400_000;
const SHORT_DATE = new Intl.DateTimeFormat('en-US', {
  timeZone: 'UTC',
  month: 'short',
  day: 'numeric',
});

/**
 * The x labels, ending in the current bucket. `today` is the project's date
 * string, stepped as UTC so the labels read the same on any host. A day window
 * reaches back `days` × 24 hours, so it touches `days + 1` dates; weeks run
 * Monday to Sunday, as ClickHouse counts them.
 */
function bucketLabels({ unit, days }: Window, today: string, hourNow: number): string[] {
  if (unit === 'hour') {
    return Array.from(
      { length: hourNow + 1 },
      (_, h) => `${h % 12 || 12}${h < 12 ? 'am' : 'pm'}`
    );
  }
  const end = Date.parse(today);
  if (unit === 'day') {
    return Array.from({ length: days + 1 }, (_, i) =>
      SHORT_DATE.format(end - (days - i) * DAY_MS)
    );
  }
  const monday = (t: number) => t - ((new Date(t).getUTCDay() + 6) % 7) * DAY_MS;
  const first = monday(end - days * DAY_MS);
  const weeks = (monday(end) - first) / (7 * DAY_MS) + 1;
  return Array.from({ length: weeks }, (_, i) =>
    SHORT_DATE.format(first + i * 7 * DAY_MS)
  );
}

/** One column of `[is_cur, i, …]` rows as two zero-filled series; buckets out of range are dropped. */
function series(rows: unknown[][], column: number, n: number) {
  const now = new Array<number>(n).fill(0);
  const prev = new Array<number>(n).fill(0);
  for (const row of rows) {
    const i = num(row[1]);
    if (!Number.isInteger(i) || i < 0 || i >= n) continue;
    (num(row[0]) === 1 ? now : prev)[i] += num(row[column]);
  }
  return { now, prev };
}

/**
 * One column of `[is_cur, …]` rows summed per period, over every row: a year
 * that starts on a Sunday touches one more week than the chart has.
 */
function periodTotals(rows: unknown[][], column: number) {
  const totals = { now: 0, prev: 0 };
  for (const row of rows) totals[num(row[0]) === 1 ? 'now' : 'prev'] += num(row[column]);
  return totals;
}

const average = (seconds: number, visits: number): number =>
  visits > 0 ? Math.round(seconds / visits) : 0;

/**
 * Headline numbers and the chart. Trend rows are `[is_cur, i, visitors, views,
 * today, hourNow]`, visits rows `[is_cur, i, visits, secondsSum, today,
 * hourNow]`. Visitors come from the totals row: people cannot be summed across
 * buckets.
 */
export function mapOverview(
  range: AnalyticsRange,
  totals: unknown[][],
  trend: unknown[][],
  visits: unknown[][]
): Overview {
  const window = windowOf(range);
  const anchor = trend[0] ?? visits[0];
  const labels = anchor ? bucketLabels(window, String(anchor[4]), num(anchor[5])) : [];
  const n = labels.length;
  const t = mapTotals(totals);
  const visitors = series(trend, 2, n);
  const views = series(trend, 3, n);
  const visitCounts = series(visits, 2, n);
  const seconds = series(visits, 3, n);
  const visitTotals = periodTotals(visits, 2);
  const secondTotals = periodTotals(visits, 3);
  const perVisit = (period: 'now' | 'prev') =>
    seconds[period].map((s, i) => average(s, visitCounts[period][i]));
  return {
    unit: window.unit,
    labels,
    metrics: [
      { key: 'visitors', total: t.visitors, before: t.prevVisitors, ...visitors },
      { key: 'views', total: t.views, before: t.prevViews, ...views },
      {
        key: 'visits',
        total: visitTotals.now,
        before: visitTotals.prev,
        ...visitCounts,
      },
      {
        key: 'seconds',
        total: average(secondTotals.now, visitTotals.now),
        before: average(secondTotals.prev, visitTotals.prev),
        now: perVisit('now'),
        prev: perVisit('prev'),
      },
    ],
  };
}

export type Live = {
  people: number;
  perMinute: number[];
  pages: { path: string; people: number }[];
};

/**
 * Rows `[ago, distinct_id, path]`. `perMinute` is oldest first, one entry per
 * minute of the last 30, each the people seen in it. Ids never leave here.
 */
export function mapLive(rows: unknown[][]): Live {
  const everyone = new Set<string>();
  const minutes = Array.from({ length: 30 }, () => new Set<string>());
  const byPath = new Map<string, Set<string>>();
  for (const [ago, id, path] of rows) {
    const person = String(id);
    everyone.add(person);
    minutes[29 - Math.min(Math.max(Math.trunc(num(ago)), 0), 29)].add(person);
    if (path === null || path === undefined) continue;
    const key = String(path);
    const people = byPath.get(key) ?? new Set<string>();
    people.add(person);
    byPath.set(key, people);
  }
  return {
    people: everyone.size,
    perMinute: minutes.map((m) => m.size),
    pages: [...byPath]
      .map(([path, people]) => ({ path, people: people.size }))
      .sort((a, b) => b.people - a.people || (a.path < b.path ? -1 : 1))
      .slice(0, 5),
  };
}

export type Share = { label: string; share: number };
export type Sources = { channels: LabelCount[]; sites: LabelCount[] };
export type Places = {
  countries: { code: string; name: string; visitors: number }[];
  cities: LabelCount[];
};
export type Tech = { devices: Share[]; browsers: LabelCount[]; systems: LabelCount[] };
export type FlowRow = {
  source: string;
  pages: [string, string | null, string | null];
  visits: number;
};

/** PostHog's channel types in plain words; anything else is `other`. */
export const CHANNELS: ReadonlyMap<string, string> = new Map([
  ['Direct', 'direct or apps'],
  ['Organic Search', 'search'],
  ['Organic Social', 'social'],
  ['Organic Video', 'video'],
  ['Referral', 'other sites'],
  ['Email', 'email'],
  ['AI', 'ai assistants'],
]);

/** A referring domain as a person would say it. */
export function siteLabel(site: string): string {
  if (site === 'com.google.android.googlequicksearchbox') return 'google app';
  return site.startsWith('www.') ? site.slice(4) : site;
}

/** Rows `[channel, site, visits]`: visits per channel, and the top five sites. */
export function mapSources(rows: unknown[][]): Sources {
  const channels = new Map<string, number>();
  const sites = new Map<string, number>();
  for (const [channel, site, visits] of rows) {
    add(channels, CHANNELS.get(String(channel)) ?? 'other', num(visits));
    if (site !== '$direct') add(sites, siteLabel(String(site)), num(visits));
  }
  return { channels: ranked(channels), sites: ranked(sites, 5) };
}

/** Rows `[code, name, city, visitors]`: visitors per country, and the top five cities. */
export function mapPlaces(rows: unknown[][]): Places {
  const countries = new Map<string, Places['countries'][number]>();
  const cities = new Map<string, LabelCount>();
  for (const [code, name, city, visitors] of rows) {
    const key = code ? String(code) : '';
    const country = countries.get(key) ?? {
      code: key,
      name: key && name ? String(name) : 'unknown',
      visitors: 0,
    };
    country.visitors += num(visitors);
    countries.set(key, country);
    if (city === null || city === undefined) continue;
    const cityKey = JSON.stringify([key, String(city)]);
    const place = cities.get(cityKey) ?? { label: String(city), count: 0 };
    place.count += num(visitors);
    cities.set(cityKey, place);
  }
  return {
    countries: [...countries.values()].sort((a, b) => b.visitors - a.visitors),
    cities: [...cities.values()].sort((a, b) => b.count - a.count).slice(0, 5),
  };
}

const DEVICE_NAMES = new Map([
  ['Desktop', 'computer'],
  ['Mobile', 'phone'],
  ['Tablet', 'tablet'],
]);

const techName = (value: unknown): string =>
  value === null || value === undefined
    ? 'unknown'
    : value === 'Mac OS X'
      ? 'macOS'
      : String(value);

/**
 * Rows `[device, browser, os, visitors]`. Devices as whole-percent shares by
 * plain name, biggest first, every unknown type counted once as `other`; top
 * four browsers and systems.
 */
export function mapTech(rows: unknown[][]): Tech {
  const devices = new Map<string, number>();
  const browsers = new Map<string, number>();
  const systems = new Map<string, number>();
  let total = 0;
  for (const [device, browser, os, visitors] of rows) {
    const n = num(visitors);
    add(devices, DEVICE_NAMES.get(String(device)) ?? 'other', n);
    add(browsers, techName(browser), n);
    add(systems, techName(os), n);
    total += n;
  }
  return {
    devices:
      total === 0
        ? []
        : ranked(devices).map(({ label, count }) => ({
            label,
            share: Math.round((count / total) * 100),
          })),
    browsers: ranked(browsers, 4),
    systems: ranked(systems, 4),
  };
}

const flowPage = (value: unknown): string | null =>
  value === null || value === undefined || value === '' ? null : String(value);

/**
 * Rows `[src, p1, p2, p3, visits]`; a visit without a first page is dropped.
 * Rows that read the same once named (`www.google.com` and `google.com`) are
 * one journey; most visits first.
 */
export function mapFlow(rows: unknown[][]): FlowRow[] {
  const journeys = new Map<string, FlowRow>();
  for (const [src, p1, p2, p3, visits] of rows) {
    const first = flowPage(p1);
    if (first === null) continue;
    const site = String(src);
    const source = site === '$direct' || site === SITE_HOST ? 'direct' : siteLabel(site);
    const pages: FlowRow['pages'] = [first, flowPage(p2), flowPage(p3)];
    const key = JSON.stringify([source, ...pages]);
    const journey = journeys.get(key) ?? { source, pages, visits: 0 };
    journey.visits += num(visits);
    journeys.set(key, journey);
  }
  return [...journeys.values()].sort((a, b) => b.visits - a.visits);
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

export type Problems = { errors: number; rageClicks: number; deadClicks: number };

export function mapProblems(rows: unknown[][]): Problems {
  const [errors, rageClicks, deadClicks] = rows[0] ?? [];
  return {
    errors: num(errors),
    rageClicks: num(rageClicks),
    deadClicks: num(deadClicks),
  };
}

// --- one call per card -----------------------------------------------------------

/** Totals, trend and visits together; one failure fails the card. */
export async function fetchOverview(
  env: PostHogQueryEnv,
  range: AnalyticsRange,
  audience: Audience
): Promise<Overview> {
  const values = audienceValues(audience);
  const [totals, trend, visits] = await Promise.all([
    runHogQL(env, totalsSql(range, audience), values),
    runHogQL(env, trendSql(range, audience), values),
    runHogQL(env, visitsSql(range, audience), values),
  ]);
  return mapOverview(range, totals, trend, visits);
}

export async function fetchLive(env: PostHogQueryEnv, audience: Audience): Promise<Live> {
  return mapLive(await runHogQL(env, liveSql(audience), audienceValues(audience)));
}

export async function fetchSources(
  env: PostHogQueryEnv,
  range: AnalyticsRange,
  audience: Audience
): Promise<Sources> {
  return mapSources(
    await runHogQL(env, sourcesSql(range, audience), audienceValues(audience))
  );
}

/** Top pages; read depth is extra, so its failure leaves the pages without it. */
export async function fetchPages(
  env: PostHogQueryEnv,
  range: AnalyticsRange,
  audience: Audience
): Promise<PageRow[]> {
  const values = audienceValues(audience);
  const [pages, depths] = await Promise.allSettled([
    runHogQL(env, pagesSql(range, audience), values),
    runHogQL(env, readDepthSql(range, audience), values),
  ]);
  if (pages.status === 'rejected') throw pages.reason;
  return mapPages(pages.value, depths.status === 'fulfilled' ? depths.value : null);
}

export async function fetchFlow(
  env: PostHogQueryEnv,
  range: AnalyticsRange,
  audience: Audience
): Promise<FlowRow[]> {
  return mapFlow(await runHogQL(env, flowSql(range, audience), audienceValues(audience)));
}

export async function fetchProblems(
  env: PostHogQueryEnv,
  range: AnalyticsRange,
  audience: Audience
): Promise<Problems> {
  return mapProblems(
    await runHogQL(env, problemsSql(range, audience), audienceValues(audience))
  );
}
