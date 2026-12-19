// The headline, chart, visits, sources and pages cards, added up from the
// visitors the read already holds (lib/visitors/read.ts): no query of their
// own, and they count exactly the people the screens count. The rows take the
// shapes the mappers in lib/posthog/query.ts were made for.
import {
  mapOverview,
  mapPages,
  mapSources,
  type Overview,
  type PageRow,
  type Sources,
} from '@/lib/posthog/query';
import type { AnalyticsRange } from '@/lib/validation';
import type { Visitor, Visitors } from '@/lib/visitors/read';

/** Bucket keys are `is_cur × CUR + bucket`. */
const CUR = 100_000;
const PAGES_MAX = 8;

/** Adds `a` and `b` to the pair at `key`. */
function tally(sums: Map<number, [number, number]>, key: number, a: number, b: number) {
  const at = sums.get(key);
  if (at) {
    at[0] += a;
    at[1] += b;
  } else {
    sums.set(key, [a, b]);
  }
}

/** `[is_cur, i, a, b, today, hourNow]` per bucket key. */
function bucketRows(
  sums: Map<number, [number, number]>,
  { today, hourNow }: Visitors
): unknown[][] {
  return [...sums].map(([key, [a, b]]) => {
    const cur = key >= CUR ? 1 : 0;
    return [cur, key - cur * CUR, a, b, today, hourNow];
  });
}

/**
 * The cards for `range` over `kept`: every visitor counted in either period
 * (one seen only in the period before counts in its "before" numbers). A
 * visitor counts in a bucket they have page views in; sources, pages and depth
 * are the range's alone; pages are the top eight by visitors, ties by path,
 * each with its furthest scroll averaged over every leave measured.
 */
export function cardsOf(
  range: AnalyticsRange,
  read: Visitors,
  kept: readonly Visitor[]
): { overview: Overview; sources: Sources; pages: PageRow[] } {
  // [visitors now, views now, visitors before, views before]
  const totals = [0, 0, 0, 0];
  const trend = new Map<number, [number, number]>();
  const visits = new Map<number, [number, number]>();
  const sources = new Map<string, number>();
  const people = new Map<string, number>();
  const scroll = new Map<string, { sum: number; n: number }>();
  for (const { window } of kept) {
    let now = false;
    let before = false;
    for (const [key, views] of window.views) {
      tally(trend, key, 1, views);
      if (key >= CUR) {
        now = true;
        totals[1] += views;
      } else {
        before = true;
        totals[3] += views;
      }
    }
    if (now) totals[0]++;
    if (before) totals[2]++;
    for (const [key, n] of window.visits)
      tally(visits, key, n, window.seconds.get(key) ?? 0);
    for (const [key, n] of window.sources) sources.set(key, (sources.get(key) ?? 0) + n);
    for (const path of window.pages) people.set(path, (people.get(path) ?? 0) + 1);
    for (const [path, { sum, n }] of window.scroll) {
      const at = scroll.get(path);
      if (at) {
        at.sum += sum;
        at.n += n;
      } else {
        scroll.set(path, { sum, n });
      }
    }
  }

  const top = [...people]
    .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1))
    .slice(0, PAGES_MAX);
  const depths = top.flatMap(([path]) => {
    const at = scroll.get(path);
    return at && at.n > 0 ? [[path, at.sum / at.n]] : [];
  });
  return {
    overview: mapOverview(
      range,
      [totals],
      bucketRows(trend, read),
      bucketRows(visits, read)
    ),
    sources: mapSources(
      [...sources].map(([key, n]) => {
        const [channel, site] = key.split('\n', 2);
        return [channel, site, n];
      })
    ),
    pages: mapPages(top, depths),
  };
}
