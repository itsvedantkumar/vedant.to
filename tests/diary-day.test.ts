// Covers lib/diary/day.ts: which day names the server accepts, and how an
// entry's instant maps to a day and a wall-clock time in a time zone, across
// the 2026 US daylight-saving changes (March 8 skips 02:00–03:00 in New York,
// November 1 repeats 01:00–02:00).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  dayBounds,
  dayIn,
  formatDay,
  formatTime,
  headingDay,
  isCalendarDay,
  isTimeZone,
  isoIn,
  wallToMs,
} from '@/lib/diary/day';

const KOLKATA = 'Asia/Kolkata';
const NY = 'America/New_York';
const UTC = 'UTC';
const HOUR = 3_600_000;

test('only real calendar dates are days', () => {
  for (const day of ['2026-12-11', '2024-02-29', '1970-01-01', '9999-12-31']) {
    assert.equal(isCalendarDay(day), true, day);
  }
  for (const day of [
    '2026-02-30',
    '2025-02-29',
    '2026-13-01',
    '2026-00-10',
    '1969-12-31',
    '2026-12-1',
    '2026-12-11 ',
    '../2026-12',
    '2026-12-11T00',
    '',
  ]) {
    assert.equal(isCalendarDay(day), false, day);
  }
});

test('only zones this runtime knows are time zones', () => {
  for (const tz of [KOLKATA, UTC, NY, 'Etc/GMT+5'])
    assert.equal(isTimeZone(tz), true, tz);
  for (const tz of ['', 'Mars/Olympus', 'Asia/Kolkata\n', `Asia/${'x'.repeat(64)}`]) {
    assert.equal(isTimeZone(tz), false, JSON.stringify(tz));
  }
});

test('the day an instant falls on depends on the zone', () => {
  // 18:45 UTC on the 11th is already 00:15 on the 12th in Kolkata.
  const late = Date.UTC(2026, 11, 11, 18, 45);
  assert.equal(dayIn(late, KOLKATA), '2026-12-12');
  assert.equal(dayIn(late, UTC), '2026-12-11');
  assert.equal(dayIn(late, NY), '2026-12-11');
  // 03:00 UTC on the 12th is still the evening of the 11th in New York.
  const early = Date.UTC(2026, 11, 12, 3, 0);
  assert.equal(dayIn(early, NY), '2026-12-11');
  assert.equal(dayIn(early, UTC), '2026-12-12');
  // Midnight New York time, either side of the spring change.
  assert.equal(dayIn(Date.UTC(2026, 2, 8, 4, 59), NY), '2026-03-07');
  assert.equal(dayIn(Date.UTC(2026, 2, 8, 5, 0), NY), '2026-03-08');
});

test('an instant reads as local ISO 8601 with the offset in force', () => {
  const ms = Date.UTC(2026, 11, 11, 14, 12, 5);
  assert.equal(isoIn(ms, KOLKATA), '2026-12-11T19:42:05+05:30');
  assert.equal(isoIn(ms, UTC), '2026-12-11T14:12:05+00:00');
  assert.equal(isoIn(ms, NY), '2026-12-11T09:12:05-05:00');
  // Milliseconds are dropped, not rounded up into the next second.
  assert.equal(isoIn(ms + 999, UTC), '2026-12-11T14:12:05+00:00');
  // Spring: 01:59 EST is followed by 03:00 EDT.
  assert.equal(isoIn(Date.UTC(2026, 2, 8, 6, 59), NY), '2026-03-08T01:59:00-05:00');
  assert.equal(isoIn(Date.UTC(2026, 2, 8, 7, 0), NY), '2026-03-08T03:00:00-04:00');
  // Autumn: 01:30 happens twice, an hour apart, told apart by the offset.
  assert.equal(isoIn(Date.UTC(2026, 10, 1, 5, 30), NY), '2026-11-01T01:30:00-04:00');
  assert.equal(isoIn(Date.UTC(2026, 10, 1, 6, 30), NY), '2026-11-01T01:30:00-05:00');
});

test('a wall-clock time names one instant in its zone', () => {
  assert.equal(wallToMs('2026-12-11T19:42', KOLKATA), Date.UTC(2026, 11, 11, 14, 12));
  assert.equal(wallToMs('2026-12-11T19:42:05', UTC), Date.UTC(2026, 11, 11, 19, 42, 5));
  assert.equal(wallToMs('2026-12-11T09:12', NY), Date.UTC(2026, 11, 11, 14, 12));
  // Each round-trips through isoIn.
  for (const tz of [KOLKATA, UTC, NY]) {
    const ms = wallToMs('2026-07-04T23:59:30', tz);
    assert.equal(isoIn(ms, tz).slice(0, 19), '2026-07-04T23:59:30', tz);
  }
  assert.ok(Number.isNaN(wallToMs('2026-12-11', UTC)));
  assert.ok(Number.isNaN(wallToMs('7:42 pm', UTC)));
  for (const bad of ['2026-12-11T24:00', '2026-12-11T12:99', '2026-02-30T10:00']) {
    assert.ok(Number.isNaN(wallToMs(bad, UTC)), bad);
  }
});

test('in the skipped spring hour a time moves forward', () => {
  assert.equal(wallToMs('2026-03-08T01:30', NY), Date.UTC(2026, 2, 8, 6, 30));
  // 02:30 never happens in New York that night: it lands at 03:30 EDT.
  assert.equal(wallToMs('2026-03-08T02:30', NY), Date.UTC(2026, 2, 8, 7, 30));
  assert.equal(wallToMs('2026-03-08T03:30', NY), Date.UTC(2026, 2, 8, 7, 30));
});

test('in the repeated autumn hour the earlier instant wins', () => {
  assert.equal(wallToMs('2026-11-01T00:59', NY), Date.UTC(2026, 10, 1, 4, 59));
  assert.equal(wallToMs('2026-11-01T01:30', NY), Date.UTC(2026, 10, 1, 5, 30));
  assert.equal(wallToMs('2026-11-01T02:00', NY), Date.UTC(2026, 10, 1, 7, 0));
});

test('a day spans local midnight to local midnight, 23 or 25 hours across a change', () => {
  assert.deepEqual(dayBounds('2026-12-11', KOLKATA), [
    Date.UTC(2026, 11, 10, 18, 30),
    Date.UTC(2026, 11, 11, 18, 30),
  ]);
  assert.deepEqual(dayBounds('2026-12-11', UTC), [
    Date.UTC(2026, 11, 11),
    Date.UTC(2026, 11, 12),
  ]);
  assert.deepEqual(dayBounds('2026-12-11', NY), [
    Date.UTC(2026, 11, 11, 5),
    Date.UTC(2026, 11, 12, 5),
  ]);
  const [springStart, springEnd] = dayBounds('2026-03-08', NY);
  assert.equal(springStart, Date.UTC(2026, 2, 8, 5));
  assert.equal(springEnd - springStart, 23 * HOUR);
  const [fallStart, fallEnd] = dayBounds('2026-11-01', NY);
  assert.equal(fallStart, Date.UTC(2026, 10, 1, 4));
  assert.equal(fallEnd - fallStart, 25 * HOUR);
  // Consecutive days tile: one ends exactly where the next begins.
  assert.equal(dayBounds('2026-03-07', NY)[1], springStart);
  assert.equal(dayBounds('2026-03-09', NY)[0], springEnd);
  // Month and year ends roll over.
  assert.equal(dayBounds('2026-12-31', UTC)[1], Date.UTC(2027, 0, 1));
  // Every instant of a day falls on it, and the end does not.
  assert.equal(dayIn(fallEnd - 1, NY), '2026-11-01');
  assert.equal(dayIn(fallEnd, NY), '2026-11-02');
});

test('a day reads as a lowercase long date, the same in every zone', () => {
  assert.equal(formatDay('2026-12-11'), 'friday, december 11, 2026');
});

test('a day heading names the month and day, and the year only when it is not this one', () => {
  assert.equal(headingDay('2026-12-11', '2026-12-12'), 'december 11');
  assert.equal(headingDay('2026-01-01', '2026-12-31'), 'january 1');
  assert.equal(headingDay('2025-12-11', '2026-12-12'), 'december 11, 2025');
  assert.equal(headingDay('2025-12-31', '2026-01-01'), 'december 31, 2025');
});

test('a time reads as a lowercase clock time in the zone', () => {
  const ms = Date.UTC(2026, 11, 11, 14, 12);
  assert.equal(formatTime(ms, KOLKATA), '7:42 pm');
  assert.equal(formatTime(ms, NY), '9:12 am');
});
