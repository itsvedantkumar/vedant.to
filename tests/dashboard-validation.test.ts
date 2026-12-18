// The dashboard's input schemas: the analytics range (bad input falls back to
// 7 days, never an error page), the `me` switch, a visitors group and a
// visitor id. Group values and ids reach HogQL, so anything outside their
// patterns must not parse.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  analyticsRangeSchema,
  includeMineSchema,
  visitorGroupSchema,
  visitorIdSchema,
} from '@/lib/validation';

test('analyticsRangeSchema: accepts the five ranges', () => {
  for (const r of ['today', '7d', '30d', '90d', '12m'] as const) {
    assert.equal(analyticsRangeSchema.parse(r), r);
  }
});

test('analyticsRangeSchema: missing or invalid falls back to 7d', () => {
  for (const r of [undefined, '', '365d', '1y', '7', 7, ['30d'], null]) {
    assert.equal(analyticsRangeSchema.parse(r), '7d', String(r));
  }
});

test('includeMineSchema: only `1` includes mine', () => {
  assert.equal(includeMineSchema.parse('1'), true);
  for (const v of [undefined, '', '0', 'true', 'yes', '11', 1, ['1'], null]) {
    assert.equal(includeMineSchema.parse(v), false, String(v));
  }
});

test('visitorGroupSchema: a dimension and a value', () => {
  assert.deepEqual(visitorGroupSchema.parse('loyalty:came-back'), {
    dim: 'loyalty',
    value: 'came-back',
  });
  assert.deepEqual(visitorGroupSchema.parse('reads:blog'), {
    dim: 'reads',
    value: 'blog',
  });
  assert.deepEqual(visitorGroupSchema.parse('depth:end'), { dim: 'depth', value: 'end' });
  assert.deepEqual(visitorGroupSchema.parse('network:data-centre'), {
    dim: 'network',
    value: 'data-centre',
  });
});

test('visitorGroupSchema: anything else reads as no group', () => {
  for (const v of [
    undefined,
    '',
    'kind:automated',
    'reads:Blog',
    "reads:blog'",
    'reads:',
    `reads:${'a'.repeat(41)}`,
    'reads:blog:x',
    'reads blog',
    ['reads:blog'],
    7,
  ]) {
    assert.equal(visitorGroupSchema.parse(v), undefined, String(v));
  }
});

test('visitorIdSchema: posthog ids pass; quotes, spaces and long ids fail', () => {
  for (const id of [
    '0193a7b2-4c1d-7e8f-9a0b-1c2d3e4f5a6b',
    'qa',
    'a_B-9',
    'x'.repeat(64),
  ]) {
    assert.equal(visitorIdSchema.parse(id), id);
  }
  for (const id of ["qa'", 'q a', 'x'.repeat(65), '', 'a/b', 'a%27', '{id}']) {
    assert.equal(visitorIdSchema.safeParse(id).success, false, id);
  }
});
