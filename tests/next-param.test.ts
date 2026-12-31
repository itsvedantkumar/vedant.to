// Covers lib/auth/next-param.ts. The login page navigates to whatever safeNext
// returns, so anything that is not a same-origin dashboard or /keystatic path
// must fall back to the dashboard home.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { safeNext } from '@/lib/auth/next-param';

test('keeps a /keystatic path with its query', () => {
  assert.equal(safeNext('/keystatic/branch/main?x=1'), '/keystatic/branch/main?x=1');
  assert.equal(safeNext('/keystatic'), '/keystatic');
});

test('keeps a dashboard path with its query', () => {
  assert.equal(safeNext('/dashboard'), '/dashboard');
  assert.equal(safeNext('/dashboard?range=30d'), '/dashboard?range=30d');
  assert.equal(safeNext('/dashboard/analytics/abc'), '/dashboard/analytics/abc');
  assert.equal(
    safeNext('/dashboard/analytics?range=90d'),
    '/dashboard/analytics?range=90d'
  );
});

test('refuses a path that merely starts with the dashboard name', () => {
  assert.equal(safeNext('/dashboardevil'), '/dashboard');
  assert.equal(safeNext('/dashboard.evil.com'), '/dashboard');
});

test('keeps the diary setup page, and only that page under /auth', () => {
  assert.equal(safeNext('/auth/keystatic/diary'), '/auth/keystatic/diary');
  assert.equal(safeNext('/auth/keystatic/diary/x'), '/dashboard');
  assert.equal(safeNext('/auth/keystatic/diary?x=1'), '/dashboard');
  assert.equal(safeNext('/auth/keystatic'), '/dashboard');
});

test('keeps the device page, and only that page', () => {
  assert.equal(safeNext('/auth/keystatic/enroll'), '/auth/keystatic/enroll');
  assert.equal(safeNext('/auth/keystatic/enroll/x'), '/dashboard');
  assert.equal(safeNext('/auth/keystatic/enroll?x=1'), '/dashboard');
});

test('falls back when next is missing', () => {
  assert.equal(safeNext(null), '/dashboard');
  assert.equal(safeNext(undefined), '/dashboard');
  assert.equal(safeNext(''), '/dashboard');
});

test('refuses a protocol-relative URL', () => {
  assert.equal(safeNext('//evil.com'), '/dashboard');
  assert.equal(safeNext('//evil.com/keystatic'), '/dashboard');
  assert.equal(safeNext('//evil.com/dashboard'), '/dashboard');
});

test('refuses absolute URLs', () => {
  assert.equal(safeNext('https://x'), '/dashboard');
  assert.equal(safeNext('https://evil.com/keystatic'), '/dashboard');
  assert.equal(safeNext('javascript:alert(1)'), '/dashboard');
});

test('refuses backslash paths, which browsers read as //', () => {
  assert.equal(safeNext('/\\evil'), '/dashboard');
  assert.equal(safeNext('/\\evil.com'), '/dashboard');
  assert.equal(safeNext('/keystatic\\..\\..\\\\evil.com'), '/dashboard');
  assert.equal(safeNext('/dashboard\\..\\\\evil.com'), '/dashboard');
});
