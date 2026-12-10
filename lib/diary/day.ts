/**
 * Diary days: one page per calendar day, named `YYYY-MM-DD` by the device's
 * local clock. The day is the page's only identity, so the server parses it
 * strictly before it becomes part of a Redis field.
 */

export const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** A real calendar date in YYYY-MM-DD, years 1970–9999. */
export function isCalendarDay(day: string): boolean {
  if (!DAY_RE.test(day)) return false;
  const date = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return false;
  const year = date.getUTCFullYear();
  return year >= 1970 && year <= 9999 && date.toISOString().slice(0, 10) === day;
}

/** Today's page on this device: its local calendar date, not UTC's. */
export function localDay(date: Date): string {
  const y = String(date.getFullYear()).padStart(4, '0');
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * "thursday, december 11, 2026". Pinned to UTC like lib/date.ts, so a day
 * reads the same everywhere: it is a name, not an instant.
 */
export function formatDay(day: string): string {
  return new Date(`${day}T00:00:00Z`)
    .toLocaleDateString('en-US', {
      timeZone: 'UTC',
      weekday: 'long',
      month: 'long',
      day: 'numeric',
      year: 'numeric',
    })
    .toLowerCase();
}

const PREVIEW_MAX = 120;

/** The first non-empty line of a page, for the days list. */
export function previewOf(text: string): string {
  const line = text
    .split('\n')
    .map((l) => l.trim())
    .find(Boolean);
  if (!line) return '';
  return line.length > PREVIEW_MAX ? `${line.slice(0, PREVIEW_MAX - 1)}…` : line;
}
