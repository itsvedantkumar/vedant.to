// Covers splitByFencedCode in scripts/lib/mdoc-utils.mjs: joining the
// segments back with '\n' must reproduce the body, so no empty text segment
// may appear around a fence.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitByFencedCode } from '../scripts/lib/mdoc-utils.mjs';

const roundTrip = (body: string) =>
  splitByFencedCode(body)
    .map((s: { lines: string[] }) => s.lines.join('\n'))
    .join('\n');

test('a body that starts with a fence round-trips', () => {
  const body = '```\nx\n```\ntext';
  assert.equal(roundTrip(body), body);
});

test('back-to-back fences round-trip', () => {
  const body = 'a\n```\nx\n```\n~~~\ny\n~~~\nb';
  assert.equal(roundTrip(body), body);
});
