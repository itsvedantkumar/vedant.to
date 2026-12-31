// Covers lib/ratelimit.ts limitByIP: one request against a per-IP bucket.
// @upstash/ratelimit and @/lib/redis are replaced by the fakes in tests/fakes/,
// so each test decides what the limiter answers and sees what it was asked.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { stub } from '@/tests/alias-hook.mjs';
import { limiter, resetLimiter } from '@/tests/fakes/ratelimit';
import { setRedis } from '@/tests/fakes/redis';

stub('@upstash/ratelimit', '@/tests/fakes/ratelimit');
stub('@/lib/redis', '@/tests/fakes/redis');

// Dynamic, not static: the stubs above have to be in place before
// lib/ratelimit loads, and static imports are hoisted above them.
const { limitByIP, makeRatelimit } = await import('@/lib/ratelimit');

function req(headers: Record<string, string>) {
  return { headers: new Headers(headers) };
}

function bucket() {
  setRedis({});
  return makeRatelimit('test', 1, '1 m');
}

afterEach(() => {
  resetLimiter();
  setRedis(null);
});

test('without a store every request passes', async () => {
  assert.equal(makeRatelimit('test', 1, '1 m'), null);
  assert.equal(await limitByIP(null, req({ 'x-forwarded-for': '203.0.113.7' })), true);
});

test('an unknown IP passes without spending anyone’s budget', async () => {
  const limit = bucket();
  limiter.answer = () => ({ success: false });
  const before = limiter.calls;
  assert.equal(await limitByIP(limit, req({})), true);
  assert.equal(limiter.calls, before);
});

test('a spent budget refuses', async () => {
  const limit = bucket();
  limiter.answer = () => ({ success: false });
  assert.equal(await limitByIP(limit, req({ 'x-forwarded-for': '203.0.113.7' })), false);
});

test('the bucket is keyed by the client entry of x-forwarded-for', async () => {
  const limit = bucket();
  const ids: string[] = [];
  limiter.answer = (_prefix, id) => {
    ids.push(id);
    return { success: true };
  };
  assert.equal(
    await limitByIP(limit, req({ 'x-forwarded-for': '203.0.113.7, 10.0.0.1' })),
    true
  );
  assert.deepEqual(ids, ['203.0.113.7']);
});

test('the addresses of one IPv6 /64 share a bucket', async () => {
  const limit = bucket();
  const ids = new Set<string>();
  limiter.answer = (_prefix, id) => {
    ids.add(id);
    return { success: true };
  };
  for (const ip of ['2001:db8:1:2::1', '2001:db8:1:2:aaaa::9', '2001:db8:1:3::1']) {
    await limitByIP(limit, req({ 'x-forwarded-for': ip }));
  }
  assert.deepEqual([...ids], ['2001:db8:1:2::/64', '2001:db8:1:3::/64']);
});

test('a store error throws, so the caller decides how to fail', async () => {
  const limit = bucket();
  limiter.answer = () => {
    throw new Error('upstash unreachable');
  };
  await assert.rejects(
    limitByIP(limit, req({ 'x-forwarded-for': '203.0.113.7' })),
    /upstash unreachable/
  );
});
