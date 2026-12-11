/**
 * Diary days and times. An entry is an instant (epoch ms); which day and
 * clock time it shows under depends on a time zone: the browser's own when V
 * reads, the agent connection's when an agent reads or writes.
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

/** An IANA zone this runtime knows, e.g. `Asia/Kolkata`. */
export function isTimeZone(tz: string): boolean {
  if (!tz || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const wallFormat = new Map<string, Intl.DateTimeFormat>();

/** The wall-clock fields of `ms` in `tz`. */
function wall(ms: number, tz: string) {
  let f = wallFormat.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    wallFormat.set(tz, f);
  }
  const p: Record<string, string> = {};
  for (const { type, value } of f.formatToParts(ms)) p[type] = value;
  return {
    day: `${p.year.padStart(4, '0')}-${p.month}-${p.day}`,
    time: `${p.hour}:${p.minute}:${p.second}`,
    utc: Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second),
  };
}

/** `tz`'s offset from UTC at instant `ms`, in ms (east positive). */
function offsetAt(ms: number, tz: string): number {
  return wall(ms, tz).utc - Math.floor(ms / 1000) * 1000;
}

/** The calendar day `ms` falls on in `tz`. */
export function dayIn(ms: number, tz: string): string {
  return wall(ms, tz).day;
}

/** `ms` as local ISO 8601 with its offset in `tz`: `2026-12-11T19:42:05+05:30`. */
export function isoIn(ms: number, tz: string): string {
  const { day, time } = wall(ms, tz);
  const off = Math.round(offsetAt(ms, tz) / 60_000);
  const sign = off < 0 ? '-' : '+';
  const abs = Math.abs(off);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `${day}T${time}${sign}${hh}:${mm}`;
}

/**
 * The instant a wall-clock time `YYYY-MM-DDTHH:MM[:SS]` names in `tz`, NaN
 * for a malformed or out-of-range one. In a repeated hour the earlier instant
 * wins; a time in a skipped hour moves forward by the gap (Temporal's
 * 'compatible').
 */
export function wallToMs(local: string, tz: string): number {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(local);
  if (!m || !isCalendarDay(m[1]) || +m[2] > 23 || +m[3] > 59 || +(m[4] ?? 0) > 59) {
    return NaN;
  }
  const [y, mo, d] = m[1].split('-').map(Number);
  const guess = Date.UTC(y, mo - 1, d, +m[2], +m[3], +(m[4] ?? 0));
  const before = guess - offsetAt(guess - 86_400_000, tz);
  const after = guess - offsetAt(guess + 86_400_000, tz);
  const fits = [before, after].filter((c) => wall(c, tz).utc === guess);
  // Neither fits only in a skipped hour: the pre-gap offset lands past it.
  return fits.length ? Math.min(...fits) : before;
}

/** [start, end) of `day` in `tz`, in epoch ms; the last day, 9999-12-31, ends 24 h later. */
export function dayBounds(day: string, tz: string): [number, number] {
  const start = wallToMs(`${day}T00:00`, tz);
  if (day === '9999-12-31') return [start, start + 86_400_000];
  const next = new Date(`${day}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  return [start, wallToMs(`${next.toISOString().slice(0, 10)}T00:00`, tz)];
}

/**
 * "friday, december 11, 2026". Pinned to UTC like lib/date.ts, so a day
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

/**
 * A timeline day heading: "december 11", and "december 11, 2025" when `day`
 * is not in the year of `today` (both YYYY-MM-DD). UTC-pinned like formatDay.
 */
export function headingDay(day: string, today: string): string {
  return new Date(`${day}T00:00:00Z`)
    .toLocaleDateString('en-US', {
      timeZone: 'UTC',
      month: 'long',
      day: 'numeric',
      ...(day.slice(0, 4) === today.slice(0, 4) ? {} : { year: 'numeric' }),
    })
    .toLowerCase();
}

/** "7:42 pm" in `tz`. */
export function formatTime(ms: number, tz: string): string {
  return new Date(ms)
    .toLocaleTimeString('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' })
    .toLowerCase();
}
