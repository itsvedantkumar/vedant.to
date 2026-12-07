// Covers proxy.ts, the /keystatic gate: which paths it runs on, and what it
// answers for each kind of caller. The only credential it accepts is a passkey
// session cookie, and it decides without any network call.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

// next/server has no "exports" map, so Node's ESM resolver needs the file name;
// same workaround as tests/guard.test.ts. Redis is made truthy and the limiter
// counts its calls, so "no limiter work" below is measured with a limiter that
// would have run.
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
               '  async limit() { globalThis.__limitCalls = (globalThis.__limitCalls ?? 0) + 1; return { success: true }; }' +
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
process.env.KEYSTATIC_SESSION_SECRET = SECRET;

// Dynamic, not static: the resolve hook above has to be registered before these
// modules (and their imports) load, and static imports are hoisted above it.
const { proxy, config } = await import('@/proxy');
const { NextRequest } = await import('next/server');
const { unstable_doesMiddlewareMatch } =
  await import('next/experimental/testing/server.js');
const { SESSION_COOKIE, bytesToB64Url, signSession } = await import('@/lib/auth/session');

function limitCalls(): number {
  return Reflect.get(globalThis, '__limitCalls') ?? 0;
}

/** A correctly signed cookie carrying any payload, built the way signSession builds one. */
async function signRaw(payload: object): Promise<string> {
  const body = bytesToB64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(SECRET),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
  return `${body}.${bytesToB64Url(new Uint8Array(sig))}`;
}

function request(path: string, headers: Record<string, string> = {}, method = 'GET') {
  return new NextRequest(`http://localhost${path}`, {
    method,
    headers: { 'x-vercel-forwarded-for': '1.2.3.4', ...headers },
  });
}

const NAVIGATE = { 'sec-fetch-mode': 'navigate', accept: 'text/html' };

test('matcher gates the CMS paths and nothing else', () => {
  const matches = (url: string) =>
    unstable_doesMiddlewareMatch({ config, nextConfig: {}, url });
  for (const url of [
    '/keystatic',
    '/keystatic/branch/main',
    '/keystatic/x.png',
    '/api/keystatic',
    '/api/keystatic/github/oauth/callback',
  ]) {
    assert.equal(matches(url), true, url);
  }
  for (const url of [
    '/',
    '/blog',
    '/auth/keystatic',
    '/auth/keystatic/enroll',
    '/api/auth/status',
    '/api/auth/webauthn/authenticate/options',
  ]) {
    assert.equal(matches(url), false, url);
  }
});

test('no credential, navigation → 307 to the login page carrying next', async () => {
  const res = await proxy(request('/keystatic/branch/main?x=1', NAVIGATE));
  assert.equal(res.status, 307);
  const location = new URL(res.headers.get('location') ?? '');
  assert.equal(location.pathname, '/auth/keystatic');
  assert.equal(location.searchParams.get('next'), '/keystatic/branch/main?x=1');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('www-authenticate'), null);
});

test('no credential, fetch → 401 JSON without a Basic challenge', async () => {
  const res = await proxy(request('/api/keystatic/tree', { accept: '*/*' }, 'POST'));
  assert.equal(res.status, 401);
  assert.deepEqual(await res.json(), { error: 'unauthorized' });
  assert.equal(res.headers.get('www-authenticate'), null);
  assert.equal(res.headers.get('cache-control'), 'no-store');
});

test('a non-GET request is never redirected, even with an HTML accept header', async () => {
  const res = await proxy(request('/keystatic', NAVIGATE, 'POST'));
  assert.equal(res.status, 401);
});

test('an anonymous request does no limiter work', async () => {
  const before = limitCalls();
  await proxy(request('/keystatic', NAVIGATE));
  await proxy(request('/api/keystatic/tree'));
  assert.equal(limitCalls() - before, 0);
});

test('a passkey session passes with a nonce CSP and no limiter work', async () => {
  const cookie = await signSession({ m: 'passkey', cid: 'abc' }, SECRET);
  const before = limitCalls();
  const res = await proxy(
    request('/keystatic', { ...NAVIGATE, cookie: `${SESSION_COOKIE}=${cookie}` })
  );
  assert.equal(res.headers.get('x-middleware-next'), '1');
  assert.match(res.headers.get('content-security-policy') ?? '', /'nonce-/);
  assert.equal(limitCalls() - before, 0);
});

test('a correctly signed password-method session is rejected', async () => {
  const now = Math.floor(Date.now() / 1000);
  const cookie = await signRaw({
    v: 1,
    sub: 'admin',
    m: 'password',
    iat: now,
    exp: now + 3600,
    jti: 'x',
  });
  const res = await proxy(
    request('/keystatic', { ...NAVIGATE, cookie: `${SESSION_COOKIE}=${cookie}` })
  );
  assert.equal(res.headers.get('x-middleware-next'), null);
  assert.equal(res.status, 307);
});

test('a Basic credential opens nothing', async () => {
  const res = await proxy(
    request('/api/keystatic/tree', { authorization: `Basic ${btoa('admin:anything')}` })
  );
  assert.equal(res.status, 401);
  assert.equal(res.headers.get('x-middleware-next'), null);
});

test('missing session secret → 503', async () => {
  delete process.env.KEYSTATIC_SESSION_SECRET;
  try {
    const res = await proxy(request('/keystatic', NAVIGATE));
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  } finally {
    process.env.KEYSTATIC_SESSION_SECRET = SECRET;
  }
});
