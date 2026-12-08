// Covers the session epoch check in requireAdmin (lib/auth/guard.ts), the
// server-side half of a stateless session: a cookie is honoured only while the
// epoch it was minted under is still the current one in Redis. Logout and
// passkey removal bump the epoch (tests/webauthn-routes.test.ts drives those
// end to end); this file pins the check itself, its fail-closed behaviour in
// production, and the CMS route that relies on it.
//
// @/lib/redis is a fake whose GET answers, fails or never answers as each test
// sets. @upstash/ratelimit and the Keystatic handler are the usual fakes.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { stub } from '@/tests/alias-hook.mjs';
import { innerCalls } from '@/tests/fakes/keystatic';
import { setRedis } from '@/tests/fakes/redis';

const values = new Map<string, number>();
let mode: 'ok' | 'error' | 'hang' = 'ok';

const fakeRedis = {
  async get(key: string): Promise<number | null> {
    if (mode === 'error') throw new Error('upstash: fetch failed');
    if (mode === 'hang') return new Promise(() => {});
    return values.get(key) ?? null;
  },
  async incr(key: string): Promise<number> {
    const next = (values.get(key) ?? 0) + 1;
    values.set(key, next);
    return next;
  },
};

stub('@/lib/redis', '@/tests/fakes/redis');
stub('@upstash/ratelimit', '@/tests/fakes/ratelimit');
stub('@keystatic/next/route-handler', '@/tests/fakes/keystatic');
stub('@/keystatic.config', '@/tests/fakes/keystatic');
setRedis(fakeRedis);

const SECRET = 'test-session-secret-at-least-32-chars!!';
process.env.KEYSTATIC_SESSION_SECRET = SECRET;

// Dynamic, not static: the stubs above have to be in place before the guard
// and its imports load, and static imports are hoisted above them.
const { requireAdmin } = await import('@/lib/auth/guard');
const { signSession } = await import('@/lib/auth/session');
const { revokeSessions } = await import('@/lib/webauthn/store');
const keystatic = await import('@/app/api/keystatic/[...params]/route');
const { NextRequest } = await import('next/server');

afterEach(() => {
  values.clear();
  mode = 'ok';
  innerCalls.length = 0;
});

function req(cookie: string) {
  return {
    headers: new Headers(),
    cookies: { get: () => ({ value: cookie }) },
  };
}

function cmsReq(cookie: string) {
  return new NextRequest('http://localhost:3000/api/keystatic/tree', {
    headers: { cookie: `ks_session=${cookie}` },
  });
}

async function inProduction<T>(run: () => Promise<T>): Promise<T> {
  const nodeEnv = process.env.NODE_ENV;
  Object.assign(process.env, { NODE_ENV: 'production' });
  try {
    return await run();
  } finally {
    Object.assign(process.env, { NODE_ENV: nodeEnv });
  }
}

test('a session minted at the current epoch is accepted', async () => {
  await revokeSessions();
  const cookie = await signSession({ m: 'passkey', ep: 1 }, SECRET);
  const auth = await requireAdmin(req(cookie));
  assert.equal(auth.ok && auth.via, 'session');
});

// Cookies minted before epochs existed carry no `ep`. They must survive the
// deploy that introduces the check (no forced re-login), and die with the
// first revocation like any other.
test('a session without an epoch is accepted at epoch 0 and refused after one revocation', async () => {
  const legacy = await signSession({ m: 'passkey' }, SECRET);
  assert.equal((await requireAdmin(req(legacy))).ok, true);

  await revokeSessions();

  assert.deepEqual(await requireAdmin(req(legacy)), {
    ok: false,
    status: 401,
    error: 'unauthorized',
  });
});

test('a session from an earlier epoch is refused, and does not reach the CMS', async () => {
  const old = await signSession({ m: 'passkey', ep: 0 }, SECRET);
  await revokeSessions();

  assert.equal((await keystatic.GET(cmsReq(old))).status, 401);
  assert.equal((await keystatic.POST(cmsReq(old))).status, 401);
  assert.deepEqual(innerCalls, []);
});

// An epoch the store has never issued means the key was lost (a flushed or
// replaced database). Every outstanding cookie is then of unknown standing.
test('a session from an epoch ahead of the store is refused', async () => {
  const ahead = await signSession({ m: 'passkey', ep: 3 }, SECRET);
  assert.equal((await requireAdmin(req(ahead))).ok, false);
});

test('a Redis error refuses a valid session in production, and the CMS with it', async () => {
  const cookie = await signSession({ m: 'passkey' }, SECRET);
  mode = 'error';

  const [auth, cms] = await inProduction(() =>
    Promise.all([requireAdmin(req(cookie)), keystatic.GET(cmsReq(cookie))])
  );

  assert.deepEqual(auth, { ok: false, status: 503, error: 'session check unavailable' });
  assert.equal(cms.status, 503);
  assert.deepEqual(innerCalls, []);
});

test('a Redis call that never answers refuses a valid session in production', async () => {
  const cookie = await signSession({ m: 'passkey' }, SECRET);
  mode = 'hang';

  const auth = await inProduction(() => requireAdmin(req(cookie)));

  assert.deepEqual(auth, { ok: false, status: 503, error: 'session check unavailable' });
});

// Local development keeps working without Upstash, as the token limiter does.
test('outside production a Redis error does not lock the owner out', async () => {
  const cookie = await signSession({ m: 'passkey' }, SECRET);
  mode = 'error';
  assert.equal((await requireAdmin(req(cookie))).ok, true);
});
