// The dashboard's input schema: the analytics range (bad input falls back to
// 7 days, never an error page).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyticsRangeSchema } from '@/lib/validation';

test('analyticsRangeSchema: accepts the three ranges', () => {
  for (const r of ['7d', '30d', '90d'] as const) {
    assert.equal(analyticsRangeSchema.parse(r), r);
  }
});

test('analyticsRangeSchema: missing or invalid falls back to 7d', () => {
  for (const r of [undefined, '', '365d', '7', 7, ['30d'], null]) {
    assert.equal(analyticsRangeSchema.parse(r), '7d', String(r));
  }
});
