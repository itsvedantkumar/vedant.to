import { dayIn, formatTime } from '@/lib/diary/day';

/** A day as the agents panel says it: "dec 2", or "dec 2, 2025" in another year than `now`. */
export function shortDate(ms: number, tz: string, now: number): string {
  const sameYear = dayIn(ms, tz).slice(0, 4) === dayIn(now, tz).slice(0, 4);
  return new Date(ms)
    .toLocaleDateString('en-US', {
      timeZone: tz,
      month: 'short',
      day: 'numeric',
      ...(sameYear ? {} : { year: 'numeric' }),
    })
    .toLowerCase();
}

/**
 * When something happened, as the agents panel says it: "today, 7:42 pm",
 * "yesterday, 9:03 am", "dec 2, 8:15 am", "dec 2, 2025".
 */
export function when(ms: number, tz: string, now: number): string {
  const day = dayIn(ms, tz);
  const today = dayIn(now, tz);
  const time = formatTime(ms, tz);
  if (day === today) return `today, ${time}`;
  if (dayIn(ms + 86_400_000, tz) === today) return `yesterday, ${time}`;
  const date = shortDate(ms, tz, now);
  return day.slice(0, 4) === today.slice(0, 4) ? `${date}, ${time}` : date;
}
