// Covers requireAdmin's handling of the two credentials it accepts: the
// passkey session cookie, and the x-enroll-token header. A sent token is
// checked instead of the cookie, and it is metered before it is compared, so a
// denied or unreachable limiter refuses even the right token.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

// The limiter stub counts its calls and answers with globalThis.__limitResult,
// so each test decides what Upstash says. @/lib/redis is made truthy so the
// guard builds its limiters at all; next/server needs the same extension fix as
// tests/guard.test.ts.
register(
  'data:text/javascript,' +
    encodeURIComponent(
      `export function resolve(specifier, context, nextResolve) {
         if (specifier === 'next/server') return nextResolve('next/server.js', context);
         if (specifier === '@/lib/redis') {
           return { url: 'data:text/javascript,export const redis = {};', shortCircuit: true };
         }
         if (specifier === '@upstash/ratelimit') {
           return {
             url: 'data:text/javascript,' + encodeURIComponent(
               'export class Ratelimit {' +
               '  static slidingWindow() { return null; }' +
               '  async limit() {' +
               '    globalThis.__limitCalls = (globalThis.__limitCalls ?? 0) + 1;' +
               '    return globalThis.__limitResult ?? { success: true };' +
               '  }' +
               '}'
             ),
             shortCircuit: true,
           };
         }
         return nextResolve(specifier, context);
       }`
    ),
  import.meta.url
);

const SECRET = 'test-session-secret-at-least-32-chars!!';
const TOKEN = 'test-enroll-token-at-least-32-chars!!!!';
process.env.KEYSTATIC_SESSION_SECRET = SECRET;
process.env.KEYSTATIC_ENROLL_TOKEN = TOKEN;

// Dynamic, not static: the resolve hook above has to be registered before the
// guard and its imports load, and static imports are hoisted above it.
const { requireAdmin } = await import('@/lib/auth/guard');
const { signSession } = await import('@/lib/auth/session');

function req(headers: Record<string, string>, cookie?: string) {
  return {
    headers: new Headers({ 'x-vercel-forwarded-for': '1.2.3.4', ...headers }),
    cookies: { get: () => (cookie ? { value: cookie } : undefined) },
  };
}

async function metered<T>(run: () => Promise<T>): Promise<{ calls: number; result: T }> {
  const before = Reflect.get(globalThis, '__limitCalls') ?? 0;
  const result = await run();
  return { calls: (Reflect.get(globalThis, '__limitCalls') ?? 0) - before, result };
}

async function withLimitResult<T>(result: object, run: () => Promise<T>): Promise<T> {
  Reflect.set(globalThis, '__limitResult', result);
  try {
    return await run();
  } finally {
    Reflect.deleteProperty(globalThis, '__limitResult');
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
