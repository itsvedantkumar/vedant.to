// Covers the metering in app/api/redact/route.ts: both budgets are spent
// before the scrypt compare, so a denied or unreachable limiter refuses even
// the right password. tests/redact-route.test.ts runs without Redis; this file
// makes @/lib/redis truthy so the route builds its limiters (its SET NX answers
// "already notified", so no unlock notice is sent), and the limiter fake
// answers what each test sets.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SITE_URL } from '@/lib/constants';
import { generateRecoveryKeyPair } from '@/lib/diary/crypto.mjs';
import { wrapRedactKey } from '@/lib/redact';
import { sealLine } from '@/lib/redact-line.mjs';
import { stub } from '@/tests/alias-hook.mjs';
import { limiter, resetLimiter } from '@/tests/fakes/ratelimit';
import { setRedis } from '@/tests/fakes/redis';

stub('@upstash/ratelimit', '@/tests/fakes/ratelimit');
stub('@/lib/redis', '@/tests/fakes/redis');
setRedis({ set: async () => null });

const PASSWORD = 'misery loves tests';
const { publicJwk, privateJwk } = await generateRecoveryKeyPair();
const LINE = await sealLine('secret line', publicJwk);
process.env.REDACT_KEY = JSON.stringify(await wrapRedactKey(privateJwk, PASSWORD));

// Dynamic, not static: the stubs above have to be in place before the route
// and its imports load, and static imports are hoisted above them.
const { POST } = await import('@/app/api/redact/route');
const { NextRequest } = await import('next/server');

function post(ip = '1.2.3.4'): InstanceType<typeof NextRequest> {
  const raw = JSON.stringify({ lines: [LINE], password: PASSWORD, page: '/daily/x' });
  return new NextRequest(`${SITE_URL}/api/redact`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(raw)),
      origin: SITE_URL,
      'x-vercel-forwarded-for': ip,
    },
    body: raw,
  });
}

type LimitAnswer = { success: boolean; reason?: string } | 'throw';

async function inProduction<T>(answer: LimitAnswer, run: () => Promise<T>): Promise<T> {
  const nodeEnv = process.env.NODE_ENV;
  Object.assign(process.env, { NODE_ENV: 'production' });
  limiter.answer = () => {
    if (answer === 'throw') throw new Error('upstash unreachable');
    return answer;
  };
  try {
    return await run();
  } finally {
    resetLimiter();
    Object.assign(process.env, { NODE_ENV: nodeEnv });
  }
}

test('a denied budget answers 429 even for the right password', async () => {
  const res = await inProduction({ success: false }, () => POST(post()));
  assert.equal(res.status, 429);
  assert.deepEqual(await res.json(), { error: 'slow down' });
});

test('a limiter timeout in production refuses with 503', async () => {
  // Upstash answers a call that outlived its timeout with success: true, so
  // taking that at face value would let every guess through unmetered.
  const res = await inProduction({ success: true, reason: 'timeout' }, () =>
    POST(post())
  );
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: 'unavailable' });
});

test('a limiter error in production refuses with 503', async () => {
  const res = await inProduction('throw', () => POST(post()));
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: 'unavailable' });
});

test('an allowed budget still opens the line in production', async () => {
  const res = await inProduction({ success: true }, () => POST(post()));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { texts: { [LINE]: 'secret line' } });
});

test('the addresses of one IPv6 /64 share a budget', async (t) => {
  t.after(resetLimiter);
  const ids = new Set<string>();
  limiter.answer = (prefix, id) => {
    if (prefix === 'redact') ids.add(id);
    return { success: false };
  };
  for (const ip of ['2001:db8:1:2::1', '2001:db8:1:2:aaaa::9']) {
    assert.equal((await POST(post(ip))).status, 429);
  }
  assert.deepEqual([...ids], ['2001:db8:1:2::/64']);
});
