// Covers lib/diary/day.ts: which day names the server accepts, and how a day
// is derived from and shown to the device.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatDay, isCalendarDay, localDay, previewOf } from '@/lib/diary/day';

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

test('today is the local calendar date, not the UTC one', () => {
  // 00:30 on the 12th in a zone ahead of UTC is still the 11th in UTC.
  const date = new Date(2026, 11, 12, 0, 30);
  assert.equal(localDay(date), '2026-12-12');
  assert.equal(localDay(new Date(2026, 0, 5, 23, 59)), '2026-01-05');
});

test('a day reads as a lowercase long date, the same in every zone', () => {
  assert.equal(formatDay('2026-12-11'), 'friday, december 11, 2026');
});

test('the preview is the first non-empty line, capped', () => {
  assert.equal(previewOf('\n\n  first line  \nsecond'), 'first line');
  assert.equal(previewOf('   \n'), '');
  const long = previewOf('x'.repeat(500));
  assert.equal(long.length, 120);
  assert.ok(long.endsWith('…'));
});
