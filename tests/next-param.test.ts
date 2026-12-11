// Covers lib/auth/next-param.ts. The login page navigates to whatever safeNext
// returns, so anything that is not a same-origin /keystatic path must fall back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { safeNext } from '@/lib/auth/next-param';

test('keeps a /keystatic path with its query', () => {
  assert.equal(safeNext('/keystatic/branch/main?x=1'), '/keystatic/branch/main?x=1');
});

test('keeps the diary setup page, and only that page under /auth', () => {
  assert.equal(safeNext('/auth/keystatic/diary'), '/auth/keystatic/diary');
  assert.equal(safeNext('/auth/keystatic/diary/x'), '/keystatic');
  assert.equal(safeNext('/auth/keystatic/diary?x=1'), '/keystatic');
  assert.equal(safeNext('/auth/keystatic'), '/keystatic');
});

test('falls back when next is missing', () => {
  assert.equal(safeNext(null), '/keystatic');
  assert.equal(safeNext(''), '/keystatic');
});

test('refuses a protocol-relative URL', () => {
  assert.equal(safeNext('//evil.com'), '/keystatic');
  assert.equal(safeNext('//evil.com/keystatic'), '/keystatic');
});

test('refuses absolute URLs', () => {
  assert.equal(safeNext('https://evil.com/keystatic'), '/keystatic');
  assert.equal(safeNext('javascript:alert(1)'), '/keystatic');
});

test('refuses backslash paths, which browsers read as //', () => {
  assert.equal(safeNext('/\\evil.com'), '/keystatic');
  assert.equal(safeNext('/keystatic\\..\\..\\\\evil.com'), '/keystatic');
});
