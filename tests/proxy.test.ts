// Covers proxy.ts, the /keystatic gate: which paths it runs on, and what it
// answers for each kind of caller. The only credential it accepts is a passkey
// session cookie, and it decides without any network call.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stub } from '@/tests/alias-hook.mjs';
import { limiter } from '@/tests/fakes/ratelimit';
import { setRedis } from '@/tests/fakes/redis';

// Redis is made truthy and the limiter counts its calls, so "no limiter work"
// below is measured with a limiter that would have run.
stub('@upstash/ratelimit', '@/tests/fakes/ratelimit');
stub('@/lib/redis', '@/tests/fakes/redis');
setRedis({});

const SECRET = 'test-session-secret-at-least-32-chars!!';
process.env.KEYSTATIC_SESSION_SECRET = SECRET;

// Dynamic, not static: the stubs above have to be in place before these
// modules (and their imports) load, and static imports are hoisted above them.
const { proxy, config } = await import('@/proxy');
const { NextRequest } = await import('next/server');
const { unstable_doesMiddlewareMatch } = await import('next/experimental/testing/server');
const { SESSION_COOKIE, bytesToB64Url, signSession } = await import('@/lib/auth/session');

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
  const before = limiter.calls;
  await proxy(request('/keystatic', NAVIGATE));
  await proxy(request('/api/keystatic/tree'));
  assert.equal(limiter.calls - before, 0);
});

test('a passkey session passes with a nonce CSP and no limiter work', async () => {
  const cookie = await signSession({ m: 'passkey', cid: 'abc' }, SECRET);
  const before = limiter.calls;
  const res = await proxy(
    request('/keystatic', { ...NAVIGATE, cookie: `${SESSION_COOKIE}=${cookie}` })
  );
  assert.equal(res.headers.get('x-middleware-next'), '1');
  assert.match(res.headers.get('content-security-policy') ?? '', /'nonce-/);
  assert.equal(limiter.calls - before, 0);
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

// --- the diary host ---------------------------------------------------------

const { DIARY_HOST, SITE_HOST } = await import('@/lib/constants');

function onDiary(path: string, method = 'GET', headers: Record<string, string> = {}) {
  return new NextRequest(`https://${DIARY_HOST}${path}`, {
    method,
    headers: { host: DIARY_HOST, ...headers },
  });
}

/** Runs `fn` as a production deployment would, where only DIARY_HOST is the diary. */
async function inProduction<T>(fn: () => Promise<T>): Promise<T> {
  process.env.VERCEL_ENV = 'production';
  try {
    return await fn();
  } finally {
    delete process.env.VERCEL_ENV;
  }
}

function assertOffRecord(res: Response, label: string) {
  assert.equal(res.headers.get('cache-control'), 'no-store', label);
  assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow, noarchive', label);
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer', label);
  assert.match(
    res.headers.get('content-security-policy') ?? '',
    /frame-ancestors 'none'/
  );
}

test('matcher runs on every diary-host path except build output', () => {
  const matches = (url: string, host: string) =>
    unstable_doesMiddlewareMatch({ config, nextConfig: {}, url, headers: { host } });
  for (const host of [DIARY_HOST, 'diary.localhost:3000']) {
    for (const url of ['/', '/robots.txt', '/api/diary/entries', '/ingest/e', '/blog']) {
      assert.equal(matches(url, host), true, `${host}${url}`);
    }
    assert.equal(matches('/_next/static/chunks/a.js', host), false, host);
  }
  assert.equal(matches('/', SITE_HOST), false);
  assert.equal(matches('/blog', SITE_HOST), false);
});

test('the diary pages get a nonce CSP that allows no third party', async () => {
  for (const path of ['/', '/record']) {
    await assertDiaryPage(path);
  }
});

async function assertDiaryPage(path: string) {
  const res = await inProduction(() => proxy(onDiary(path)));
  // The page is reached by next.config's rewrite, not a proxy rewrite (which
  // Next can treat as external); the nonce rides on the request headers.
  assert.equal(res.headers.get('x-middleware-rewrite'), null);
  assert.equal(res.headers.get('x-middleware-next'), '1');
  assert.match(
    res.headers.get('x-middleware-request-x-nonce') ?? '',
    /^[A-Za-z0-9+/=]+$/
  );
  const csp = res.headers.get('content-security-policy') ?? '';
  assert.match(csp, /script-src 'self' 'nonce-[A-Za-z0-9+/=]+'/);
  assert.match(csp, /connect-src 'self';/);
  assert.match(csp, /form-action 'none'/);
  assert.match(csp, /base-uri 'none'/);
  // Audio plays from a blob: URL of the decrypted file, and nothing else.
  assert.match(csp, /media-src blob:;/);
  assert.doesNotMatch(csp, /https:|\*/);
  assertOffRecord(res, path);
}

test('with R2 set, the diary pages may also fetch from the storage API, and nothing else may', async () => {
  const keys = {
    R2_ACCOUNT_ID: 'f'.repeat(32),
    R2_ACCESS_KEY_ID: 'k'.repeat(32),
    R2_SECRET_ACCESS_KEY: 's'.repeat(64),
  };
  Object.assign(process.env, keys);
  try {
    const storage = `https://${keys.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
    for (const path of ['/', '/record']) {
      const csp =
        (await inProduction(() => proxy(onDiary(path)))).headers.get(
          'content-security-policy'
        ) ?? '';
      assert.ok(csp.includes(`; connect-src 'self' ${storage}; `), `${path}: ${csp}`);
      assert.match(csp, /media-src blob:;/, path);
      assert.equal(csp.split(storage).length, 2, `${path}: one mention`);
    }
    // The nonce-less policy (API answers, 404s) and the CMS's stay as they were.
    for (const path of ['/api/diary/entries', '/blog']) {
      const csp =
        (await inProduction(() => proxy(onDiary(path)))).headers.get(
          'content-security-policy'
        ) ?? '';
      assert.equal(
        csp,
        "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        path
      );
    }
    const cookie = await signSession({ m: 'passkey', cid: 'abc' }, SECRET);
    const cms = await proxy(
      request('/keystatic', { ...NAVIGATE, cookie: `${SESSION_COOKIE}=${cookie}` })
    );
    assert.doesNotMatch(cms.headers.get('content-security-policy') ?? '', /r2\./);
  } finally {
    for (const name of Object.keys(keys)) delete process.env[name];
  }
  // Without R2 the page's connect-src is 'self' alone (assertDiaryPage above).
  await assertDiaryPage('/');
});

test('the diary host answers 404 for everything that is not the diary', async () => {
  for (const path of [
    '/ingest/e',
    '/ingest/static/array.js',
    '/keystatic',
    '/blog',
    '/diary',
    '/diary/record',
    '/record/x',
  ]) {
    const res = await inProduction(() => proxy(onDiary(path, 'GET', NAVIGATE)));
    assert.equal(res.status, 404, path);
    assertOffRecord(res, path);
  }
});

test('the diary host disallows every crawler', async () => {
  const res = await inProduction(() => proxy(onDiary('/robots.txt')));
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'User-agent: *\nDisallow: /\n');
  assertOffRecord(res, 'robots');
});

test('the diary pages take GET only', async () => {
  for (const path of ['/', '/record']) {
    const res = await inProduction(() => proxy(onDiary(path, 'POST')));
    assert.equal(res.status, 405, path);
    assert.equal(res.headers.get('allow'), 'GET, HEAD', path);
  }
});

test('diary APIs pass through, still off the record', async () => {
  const res = await inProduction(() => proxy(onDiary('/api/diary/entries')));
  assert.equal(res.headers.get('x-middleware-next'), '1');
  assertOffRecord(res, 'api');
  // Only the page plays audio; an API answer loads nothing at all.
  assert.doesNotMatch(res.headers.get('content-security-policy') ?? '', /media-src/);
});

test('the site host never reaches the diary branch, even in production', async () => {
  const req = new NextRequest(`https://${SITE_HOST}/keystatic`, {
    headers: { host: SITE_HOST, ...NAVIGATE },
  });
  const res = await inProduction(() => proxy(req));
  assert.equal(res.status, 307);
  assert.equal(res.headers.get('x-robots-tag'), null);
});

test('a look-alike diary host passes public paths untouched and gates the CMS', async () => {
  const on = (path: string) =>
    new NextRequest(`https://diary.example.test${path}`, {
      headers: { host: 'diary.example.test', ...NAVIGATE },
    });
  const page = await inProduction(() => proxy(on('/blog')));
  assert.equal(page.headers.get('x-middleware-next'), '1');
  assert.equal(page.headers.get('content-security-policy'), null);
  assert.equal((await inProduction(() => proxy(on('/keystatic')))).status, 307);
});
