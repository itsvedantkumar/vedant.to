import { dayIn, formatTime } from '@/lib/diary/day';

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
  const sameYear = day.slice(0, 4) === today.slice(0, 4);
  const date = new Date(ms)
    .toLocaleDateString('en-US', {
      timeZone: tz,
      month: 'short',
      day: 'numeric',
      ...(sameYear ? {} : { year: 'numeric' }),
    })
    .toLowerCase();
  return sameYear ? `${date}, ${time}` : date;
}
