// lib/redis.ts builds its client at import, and everything that touches Redis
// imports it. A malformed Upstash variable must leave Redis off (callers
// already degrade on `null`), never fail the import and every route with it.
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('a malformed Upstash URL yields a null client instead of throwing', async () => {
  process.env.UPSTASH_REDIS_REST_URL = 'not a url';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
  const logged: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void logged.push(args);
  try {
    // Dynamic: the client is built from the env at import, so the env has to
    // be set first.
    const { redis } = await import('@/lib/redis');
    assert.equal(redis, null);
  } finally {
    console.error = original;
  }
  assert.equal(logged.length, 1);
  assert.doesNotMatch(logged.flat().join(' '), /test-token/);
});
