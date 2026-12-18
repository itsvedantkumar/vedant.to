// The dashboard's input schemas: the analytics range (bad input falls back to
// 7 days, never an error page) and a writings note (bounded, never empty).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyticsRangeSchema, writingInputSchema } from '@/lib/validation';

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

test('writingInputSchema: trims the title and keeps the body as written', () => {
  const out = writingInputSchema.parse({ title: '  hello  ', body: '  line\n' });
  assert.deepEqual(out, { title: 'hello', body: '  line\n' });
});

test('writingInputSchema: title only or body only is fine', () => {
  assert.ok(writingInputSchema.safeParse({ title: 't', body: '' }).success);
  assert.ok(writingInputSchema.safeParse({ title: '', body: 'b' }).success);
});

test('writingInputSchema: refuses empty, oversize and wrong-typed notes', () => {
  const bad: unknown[] = [
    { title: '', body: '' },
    { title: '   ', body: '' },
    { title: 'x'.repeat(201), body: '' },
    { title: '', body: 'x'.repeat(50_001) },
    { title: 1, body: 'b' },
    { title: 't' },
    { body: 'b' },
    null,
    'text',
  ];
  for (const input of bad) {
    assert.equal(
      writingInputSchema.safeParse(input).success,
      false,
      JSON.stringify(input)
    );
  }
});

test('writingInputSchema: limits are inclusive', () => {
  assert.ok(
    writingInputSchema.safeParse({ title: 'x'.repeat(200), body: 'y'.repeat(50_000) })
      .success
  );
});
