// Number formatting for the analytics dashboard, shared by server and client
// components: no server imports here.

const COUNT = new Intl.NumberFormat('en-US');

export function formatCount(n: number): string {
  return COUNT.format(n);
}

/** `48s`, `1m 48s`, `2m`, `1h 05m`. */
export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) {
    const rest = s % 60;
    return rest
      ? `${Math.floor(s / 60)}m ${String(rest).padStart(2, '0')}s`
      : `${s / 60}m`;
  }
  const minutes = Math.floor((s % 3600) / 60);
  return `${Math.floor(s / 3600)}h ${String(minutes).padStart(2, '0')}m`;
}

export type Change = { direction: 'up' | 'down' | 'same'; percent: number };

/** This period against the one before, in whole percent; null when there is nothing before. */
export function changeOf(total: number, before: number): Change | null {
  if (before === 0) return null;
  const percent = Math.round((Math.abs(total - before) / before) * 100);
  if (percent === 0) return { direction: 'same', percent };
  return { direction: total > before ? 'up' : 'down', percent };
}

/**
 * The chart's top: four equal ticks of a round step, the smallest that reaches
 * `max`, never under 4. Steps are 1, 2 or 5 × 10^k, and 25, 250, …: a 2.5 step
 * would put 7.5 on the axis.
 */
export function niceMax(max: number): number {
  if (!(max > 4)) return 4;
  for (let scale = 1; ; scale *= 10) {
    for (const step of scale === 1 ? [1, 2, 5] : [1, 2, 2.5, 5]) {
      if (4 * step * scale >= max) return 4 * step * scale;
    }
  }
}
