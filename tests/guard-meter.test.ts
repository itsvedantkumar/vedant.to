// Covers requireAdmin's handling of the two credentials it accepts: the
// passkey session cookie, and the x-enroll-token header. A sent token is
// checked instead of the cookie, and it is metered before it is compared, so a
// denied or unreachable limiter refuses even the right token.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stub } from '@/tests/alias-hook.mjs';
import { limiter, resetLimiter } from '@/tests/fakes/ratelimit';
import { setRedis } from '@/tests/fakes/redis';

// The limiter fake counts its calls and answers what each test sets, so each
// test decides what Upstash says. Redis is made truthy so the guard builds its
// limiters at all.
stub('@upstash/ratelimit', '@/tests/fakes/ratelimit');
stub('@/lib/redis', '@/tests/fakes/redis');
setRedis({});

const SECRET = 'test-session-secret-at-least-32-chars!!';
const TOKEN = 'test-enroll-token-at-least-32-chars!!!!';
process.env.KEYSTATIC_SESSION_SECRET = SECRET;
process.env.KEYSTATIC_ENROLL_TOKEN = TOKEN;

// Dynamic, not static: the stubs above have to be in place before the guard
// and its imports load, and static imports are hoisted above them.
const { requireAdmin } = await import('@/lib/auth/guard');
const { signSession } = await import('@/lib/auth/session');

function req(headers: Record<string, string>, cookie?: string) {
  return {
    headers: new Headers({ 'x-vercel-forwarded-for': '1.2.3.4', ...headers }),
    cookies: { get: () => (cookie ? { value: cookie } : undefined) },
  };
}

async function metered<T>(run: () => Promise<T>): Promise<{ calls: number; result: T }> {
  const before = limiter.calls;
  const result = await run();
  return { calls: limiter.calls - before, result };
}

async function withLimitResult<T>(
  result: { success: boolean; reason?: string },
  run: () => Promise<T>
): Promise<T> {
  limiter.answer = () => result;
  try {
    return await run();
  } finally {
    resetLimiter();
  }
}

test('a passkey session is accepted without metering', async () => {
  const cookie = await signSession({ m: 'passkey' }, SECRET);
  const { calls, result } = await metered(() => requireAdmin(req({}, cookie)));
  assert.equal(calls, 0);
  assert.equal(result.ok && result.via, 'session');
});

test('the correct token is metered and accepted', async () => {
  const { calls, result } = await metered(() =>
    requireAdmin(req({ 'x-enroll-token': TOKEN }))
  );
  assert.ok(calls >= 1, `expected at least one limiter call, saw ${calls}`);
  assert.deepEqual(result, { ok: true, via: 'token', session: null });
});

test('an explicit token wins over a valid session cookie', async () => {
  const cookie = await signSession({ m: 'passkey' }, SECRET);
  const auth = await requireAdmin(req({ 'x-enroll-token': 'wrong-token' }, cookie));
  assert.deepEqual(auth, { ok: false, status: 401, error: 'unauthorized' });
});

test('a denied budget refuses even the correct token', async () => {
  const auth = await withLimitResult({ success: false }, () =>
    requireAdmin(req({ 'x-enroll-token': TOKEN }))
  );
  assert.deepEqual(auth, { ok: false, status: 429, error: 'too many attempts' });
});

test('a limiter timeout fails closed in production', async () => {
  const nodeEnv = process.env.NODE_ENV;
  Object.assign(process.env, { NODE_ENV: 'production' });
  try {
    const auth = await withLimitResult({ success: true, reason: 'timeout' }, () =>
      requireAdmin(req({ 'x-enroll-token': TOKEN }))
    );
    assert.deepEqual(auth, { ok: false, status: 429, error: 'too many attempts' });
  } finally {
    Object.assign(process.env, { NODE_ENV: nodeEnv });
  }
});

/** Only the site-wide bucket is spent; every address still has its own budget. */
async function withGlobalSpent<T>(run: () => Promise<T>): Promise<T> {
  limiter.answer = (prefix) => ({ success: prefix !== 'keystatic:token-global' });
  try {
    return await run();
  } finally {
    resetLimiter();
  }
}

test('attempts by others never refuse the correct token', async () => {
  await withGlobalSpent(async () => {
    assert.equal((await requireAdmin(req({ 'x-enroll-token': TOKEN }))).ok, true);
    assert.deepEqual(await requireAdmin(req({ 'x-enroll-token': 'wrong-token' })), {
      ok: false,
      status: 429,
      error: 'too many attempts',
    });
  });
});

test('a short token stays under the site-wide budget', async () => {
  const short = 'short-token';
  process.env.KEYSTATIC_ENROLL_TOKEN = short;
  try {
    const auth = () => requireAdmin(req({ 'x-enroll-token': short }));
    assert.equal((await auth()).ok, true);
    assert.deepEqual(await withGlobalSpent(auth), {
      ok: false,
      status: 429,
      error: 'too many attempts',
    });
  } finally {
    process.env.KEYSTATIC_ENROLL_TOKEN = TOKEN;
  }
});

test('the addresses of one IPv6 /64 share a token budget', async () => {
  const ids = new Set<string>();
  limiter.answer = (prefix, id) => {
    if (prefix === 'keystatic:token') ids.add(id);
    return { success: true };
  };
  try {
    for (const ip of ['2001:db8:1:2::1', '2001:db8:1:2:aaaa::9']) {
      await requireAdmin(req({ 'x-enroll-token': TOKEN, 'x-vercel-forwarded-for': ip }));
    }
  } finally {
    resetLimiter();
  }
  assert.deepEqual([...ids], ['2001:db8:1:2::/64']);
});
