// The trend chart's arithmetic, apart from React so it can be tested: which
// point a pointer is on, whether a picked point still belongs to the chart's
// data, and the y axis. No server imports: the trend card runs in the browser.
import { formatCount, formatDuration, niceMax } from '@/lib/posthog/format';
import type { MetricKey } from '@/lib/posthog/query';

export const valueOf = (key: MetricKey, n: number): string =>
  key === 'seconds' ? formatDuration(n) : formatCount(n);

/** The point nearest `x` on a chart starting at `left`, clamped to its `n` points; null with nothing to pick. */
export function pointAt(
  x: number,
  left: number,
  width: number,
  n: number
): number | null {
  if (n === 0 || width === 0) return null;
  const at = Math.round(((x - left) / width) * (n - 1));
  return Math.min(Math.max(at, 0), n - 1);
}

/** A point as picked, with the labels of the data it was picked on. */
export type Picked = { labels: string[]; at: number };

/**
 * The picked point, if it was picked on these labels. A range change keeps the
 * card's state but brings new labels: the old index would name another date,
 * or none, so it is dropped.
 */
export function pickedOn(picked: Picked | null, labels: string[]): number | null {
  return picked?.labels === labels ? picked.at : null;
}

/**
 * The y axis for a series peaking at `peak`: its top and five tick labels, top
 * down. Times past a minute run in whole minutes, so the ticks read `8m · 6m`.
 */
export function chartScale(
  key: MetricKey,
  peak: number
): { top: number; ticks: string[] } {
  const top = key === 'seconds' && peak > 60 ? 60 * niceMax(peak / 60) : niceMax(peak);
  return { top, ticks: [1, 0.75, 0.5, 0.25, 0].map((f) => valueOf(key, top * f)) };
}
