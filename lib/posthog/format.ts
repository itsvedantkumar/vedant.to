// Number formatting for the analytics dashboard, shared by server and client
// components: no server imports here.

const COUNT = new Intl.NumberFormat('en-US');

export function formatCount(n: number): string {
  return COUNT.format(n);
}

/** `48s`, `1m 48s`, `1h 05m`. */
export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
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

/** The chart's top: the smallest of 1, 2, 4 or 8 × 10^k at or above `max`, never under 4. */
export function niceMax(max: number): number {
  if (!(max > 4)) return 4;
  for (let scale = 1; ; scale *= 10) {
    for (const step of [1, 2, 4, 8]) {
      if (step * scale >= max) return step * scale;
    }
  }
}
