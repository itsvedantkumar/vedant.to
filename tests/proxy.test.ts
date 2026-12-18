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

test('matcher runs on the admin paths and nothing public', () => {
  const matches = (url: string) =>
    unstable_doesMiddlewareMatch({ config, nextConfig: {}, url });
  for (const url of [
    '/keystatic',
    '/keystatic/branch/main',
    '/keystatic/x.png',
    '/api/keystatic',
    '/api/keystatic/github/oauth/callback',
    '/dashboard',
    '/dashboard/analytics/x',
    '/api/dashboard/any',
    '/api/dashboard/any/x',
    // Matched so production can move them to the admin host.
    '/auth/keystatic',
    '/auth/keystatic/enroll',
    '/api/auth/status',
    '/api/auth/webauthn/authenticate/options',
  ]) {
    assert.equal(matches(url), true, url);
  }
  for (const url of ['/', '/blog', '/whisper', '/api/whisper', '/ingest/e']) {
    assert.equal(matches(url), false, url);
  }
});

test('outside production the login pages and APIs pass through untouched', async () => {
  for (const path of ['/auth/keystatic', '/auth/keystatic/enroll', '/api/auth/status']) {
    const res = await proxy(request(path, NAVIGATE));
    assert.equal(res.headers.get('x-middleware-next'), '1', path);
    assert.equal(res.headers.get('content-security-policy'), null, path);
    assert.equal(res.headers.get('cache-control'), null, path);
  }
});

test('outside production the dashboard is gated by path like the CMS', async () => {
  const nav = await proxy(request('/dashboard/analytics?x=1', NAVIGATE));
  assert.equal(nav.status, 307);
  const location = new URL(nav.headers.get('location') ?? '');
  assert.equal(location.pathname, '/auth/keystatic');
  assert.equal(location.searchParams.get('next'), '/dashboard/analytics?x=1');

  const api = await proxy(request('/api/dashboard/any', { accept: '*/*' }, 'POST'));
  assert.equal(api.status, 401);
  assert.deepEqual(await api.json(), { error: 'unauthorized' });

  const cookie = await signSession({ m: 'passkey', cid: 'abc' }, SECRET);
  const ok = await proxy(
    request('/dashboard', { ...NAVIGATE, cookie: `${SESSION_COOKIE}=${cookie}` })
  );
  assert.equal(ok.headers.get('x-middleware-next'), '1');
  assert.match(ok.headers.get('content-security-policy') ?? '', /'nonce-/);
});

test('outside production /keystatic is still served by path, even on a preview', async () => {
  process.env.VERCEL_ENV = 'preview';
  try {
    const res = await proxy(request('/keystatic', NAVIGATE));
    assert.equal(res.status, 307);
    assert.equal(new URL(res.headers.get('location') ?? '').pathname, '/auth/keystatic');
  } finally {
    delete process.env.VERCEL_ENV;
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

const { ADMIN_HOST, ADMIN_URL, DIARY_HOST, SITE_HOST } = await import('@/lib/constants');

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
  assert.equal(res.status, 308);
  assert.notEqual(res.headers.get('x-robots-tag'), 'noindex, nofollow, noarchive');
});

test('a look-alike diary host passes public paths untouched and moves the CMS', async () => {
  const on = (path: string) =>
    new NextRequest(`https://diary.example.test${path}`, {
      headers: { host: 'diary.example.test', ...NAVIGATE },
    });
  const page = await inProduction(() => proxy(on('/blog')));
  assert.equal(page.headers.get('x-middleware-next'), '1');
  assert.equal(page.headers.get('content-security-policy'), null);
  assert.equal((await inProduction(() => proxy(on('/keystatic')))).status, 308);
});

// --- the admin host -----------------------------------------------------------

function onHost(
  host: string,
  path: string,
  headers: Record<string, string> = {},
  method = 'GET'
) {
  return new NextRequest(`https://${host}${path}`, {
    method,
    headers: { host, 'x-vercel-forwarded-for': '1.2.3.4', ...headers },
  });
}
const onAdmin = (path: string, headers?: Record<string, string>, method?: string) =>
  onHost(ADMIN_HOST, path, headers, method);
const onSite = (path: string, headers?: Record<string, string>, method?: string) =>
  onHost(SITE_HOST, path, headers, method);

function assertAdminOffRecord(res: Response, label: string) {
  assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow', label);
  assert.equal(res.headers.get('cache-control'), 'no-store', label);
  assert.match(
    res.headers.get('content-security-policy') ?? '',
    /default-src 'self'/,
    label
  );
}

test('matcher runs on every admin-host path except build output', () => {
  const matches = (url: string, host: string) =>
    unstable_doesMiddlewareMatch({ config, nextConfig: {}, url, headers: { host } });
  for (const url of ['/', '/robots.txt', '/blog', '/ingest/e', '/auth/keystatic']) {
    assert.equal(matches(url, ADMIN_HOST), true, url);
  }
  assert.equal(matches('/_next/static/chunks/a.js', ADMIN_HOST), false);
});

test('admin host: `/` without a session → login, then the dashboard', async () => {
  const res = await inProduction(() => proxy(onAdmin('/', NAVIGATE)));
  assert.equal(res.status, 307);
  const location = new URL(res.headers.get('location') ?? '');
  assert.equal(location.pathname, '/auth/keystatic');
  assert.equal(location.search, '?next=%2Fdashboard');
  assertAdminOffRecord(res, '/');
});

test('admin host: a forged session cookie is refused like none', async () => {
  const forged = await signSession(
    { m: 'passkey', cid: 'abc' },
    'some-other-secret-at-least-32-chars!!!'
  );
  for (const path of ['/', '/dashboard', '/keystatic']) {
    const res = await inProduction(() =>
      proxy(onAdmin(path, { ...NAVIGATE, cookie: `${SESSION_COOKIE}=${forged}` }))
    );
    assert.equal(res.status, 307, path);
    assert.equal(res.headers.get('x-middleware-next'), null, path);
  }
  const api = await inProduction(() =>
    proxy(
      onAdmin('/api/dashboard/any', { cookie: `${SESSION_COOKIE}=${forged}` }, 'POST')
    )
  );
  assert.equal(api.status, 401);
});

test('admin host: dashboard and editor APIs without a session → 401 JSON', async () => {
  for (const path of [
    '/api/dashboard/any',
    '/api/dashboard/any/x',
    '/api/keystatic/tree',
  ]) {
    const res = await inProduction(() => proxy(onAdmin(path, { accept: '*/*' }, 'POST')));
    assert.equal(res.status, 401, path);
    assert.deepEqual(await res.json(), { error: 'unauthorized' }, path);
    assertAdminOffRecord(res, path);
  }
});

test('admin host: a passkey session reaches `/`, the dashboard and the editor with a nonce CSP', async () => {
  const cookie = await signSession({ m: 'passkey', cid: 'abc' }, SECRET);
  for (const path of ['/', '/dashboard/analytics', '/keystatic', '/api/dashboard/any']) {
    const res = await inProduction(() =>
      proxy(onAdmin(path, { ...NAVIGATE, cookie: `${SESSION_COOKIE}=${cookie}` }))
    );
    assert.equal(res.headers.get('x-middleware-next'), '1', path);
    // `/` becomes /dashboard by next.config's rewrite, never a proxy rewrite.
    assert.equal(res.headers.get('x-middleware-rewrite'), null, path);
    assert.match(res.headers.get('content-security-policy') ?? '', /'nonce-/, path);
    assert.match(
      res.headers.get('x-middleware-request-x-nonce') ?? '',
      /^[A-Za-z0-9+/=]+$/
    );
    assertAdminOffRecord(res, path);
  }
});

test('admin host: login pages, auth APIs and assets pass through, off the record', async () => {
  for (const path of [
    '/auth/keystatic',
    '/auth/keystatic/enroll',
    '/api/auth/status',
    '/api/auth/webauthn/authenticate/options',
    '/images/a.png',
    '/icon.png',
    '/apple-icon.png',
    '/favicon.ico',
  ]) {
    const res = await inProduction(() => proxy(onAdmin(path, NAVIGATE)));
    assert.equal(res.headers.get('x-middleware-next'), '1', path);
    assert.doesNotMatch(
      res.headers.get('content-security-policy') ?? '',
      /'nonce-/,
      path
    );
    assertAdminOffRecord(res, path);
  }
});

test('admin host: public pages, PostHog and other APIs are 404', async () => {
  for (const path of [
    '/blog',
    '/blog/x',
    '/whisper',
    '/ingest/x',
    '/ingest/static/array.js',
    '/api/whisper',
    '/api/diary/entries',
    '/diary',
    '/auth/keystatics',
    '/dashboardx',
    '/rss.xml',
  ]) {
    const res = await inProduction(() => proxy(onAdmin(path, NAVIGATE)));
    assert.equal(res.status, 404, path);
    assert.equal(res.headers.get('x-middleware-next'), null, path);
    assertAdminOffRecord(res, path);
  }
});

test('admin host: robots.txt disallows every crawler', async () => {
  const res = await inProduction(() => proxy(onAdmin('/robots.txt')));
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'User-agent: *\nDisallow: /\n');
  assertAdminOffRecord(res, 'robots');
});

test('site host in production: the editor, login and dashboard move to the admin host', async () => {
  for (const path of [
    '/keystatic',
    '/keystatic/branch/main?x=1',
    '/auth/keystatic',
    '/auth/keystatic/enroll',
    '/auth/keystatic?next=%2Fkeystatic',
    '/dashboard',
    '/dashboard/analytics?range=30d',
  ]) {
    const res = await inProduction(() => proxy(onSite(path, NAVIGATE)));
    assert.equal(res.status, 308, path);
    assert.equal(res.headers.get('location'), `${ADMIN_URL}${path}`, path);
    // Never cached, so a rollback does not strand a browser in a redirect loop.
    assert.equal(res.headers.get('cache-control'), 'no-store', path);
  }
});

test('site host in production: the editor, auth and dashboard APIs are 404 JSON', async () => {
  const cookie = await signSession({ m: 'passkey', cid: 'abc' }, SECRET);
  for (const path of [
    '/api/keystatic',
    '/api/keystatic/x',
    '/api/auth/status',
    '/api/auth/webauthn/authenticate/options',
    '/api/dashboard/any',
  ]) {
    for (const method of ['GET', 'POST']) {
      const res = await inProduction(() =>
        proxy(onSite(path, { cookie: `${SESSION_COOKIE}=${cookie}` }, method))
      );
      assert.equal(res.status, 404, `${method} ${path}`);
      assert.deepEqual(await res.json(), { error: 'not found' }, path);
      assert.equal(res.headers.get('x-middleware-next'), null, path);
    }
  }
});

test('site host in production: lookalike paths are not moved', async () => {
  for (const path of ['/keystaticx', '/dashboardx', '/auth/keystaticx']) {
    const res = await inProduction(() => proxy(onSite(path, NAVIGATE)));
    assert.equal(res.headers.get('x-middleware-next'), '1', path);
  }
});

// --- percent-encoded paths ------------------------------------------------------
// Routing decodes the path, so `/%64ashboard` is the dashboard. These used to
// skip the proxy (the matcher saw the raw path), so the site host never moved
// them and their APIs were not refused there.

test('matcher runs on percent-encoded paths, not on build output', () => {
  const matches = (url: string) =>
    unstable_doesMiddlewareMatch({ config, nextConfig: {}, url });
  for (const url of [
    '/%64ashboard',
    '/%61uth/keystatic',
    '/api/%64ashboard/any',
    '/%6Beystatic',
  ]) {
    assert.equal(matches(url), true, url);
  }
  for (const url of ['/blog', '/_next/static/%61.js']) {
    assert.equal(matches(url), false, url);
  }
});

test('site host in production: encoded editor, login and dashboard paths move too', async () => {
  for (const [path, to] of [
    ['/%64ashboard', '/dashboard'],
    ['/%61uth/keystatic', '/auth/keystatic'],
    ['/%6Beystatic/branch/main?x=1', '/keystatic/branch/main?x=1'],
  ]) {
    const res = await inProduction(() => proxy(onSite(path, NAVIGATE)));
    assert.equal(res.status, 308, path);
    assert.equal(res.headers.get('location'), `${ADMIN_URL}${to}`, path);
  }
  for (const path of ['/api/%64ashboard/any', '/api/%61uth/status']) {
    const res = await inProduction(() => proxy(onSite(path, {}, 'POST')));
    assert.equal(res.status, 404, path);
    assert.deepEqual(await res.json(), { error: 'not found' }, path);
  }
});

test('admin host: encoded and dot-segment paths go to their canonical, gated spelling', async () => {
  const cookie = await signSession({ m: 'passkey', cid: 'abc' }, SECRET);
  const signedIn = { ...NAVIGATE, cookie: `${SESSION_COOKIE}=${cookie}` };
  // With a session too: the router must only ever see the canonical path.
  for (const headers of [NAVIGATE, signedIn]) {
    const page = await inProduction(() => proxy(onAdmin('/%64ashboard?x=1', headers)));
    assert.equal(page.status, 308);
    assert.equal(page.headers.get('location'), `https://${ADMIN_HOST}/dashboard?x=1`);
    assertAdminOffRecord(page, '/%64ashboard');
  }
  // Starts like the ungated auth API, decodes to a dashboard API: gated, not
  // passed through, at every hop.
  const api = await inProduction(() =>
    proxy(onAdmin('/api/auth/..%2F%64ashboard/any', {}, 'POST'))
  );
  assert.equal(api.status, 308);
  const to = new URL(api.headers.get('location') ?? '').pathname;
  assert.equal(to, '/api/auth/..%2Fdashboard/any');
  const there = await inProduction(() => proxy(onAdmin(to, {}, 'POST')));
  assert.equal(there.status, 401);
});

test('admin host: Keystatic’s own encoded separators reach the editor unchanged', async () => {
  const cookie = await signSession({ m: 'passkey', cid: 'abc' }, SECRET);
  const path = '/keystatic/branch/feat%2Fx/collection/quotes/item/a%2Cb';
  const res = await inProduction(() =>
    proxy(onAdmin(path, { ...NAVIGATE, cookie: `${SESSION_COOKIE}=${cookie}` }))
  );
  assert.equal(res.headers.get('x-middleware-next'), '1');
  assert.equal(res.headers.get('location'), null);
});

// `%2F..` may or may not climb out of the editor's path, depending on how the
// router reads it; either way the request is the editor's until proven not.
const CLIMB = '/keystatic/a%2F..%2F..%2Fblog';

test('site host in production: an encoded climb out of the editor still moves', async () => {
  const page = await inProduction(() => proxy(onSite(CLIMB, NAVIGATE)));
  assert.equal(page.status, 308);
  assert.equal(page.headers.get('location'), `${ADMIN_URL}${CLIMB}`);
  const api = await inProduction(() =>
    proxy(onSite('/api/keystatic/a%2F..%2F..%2Fx', {}, 'POST'))
  );
  assert.equal(api.status, 404);
});

test('an encoded climb out of the editor is gated outside production and on the admin host', async () => {
  const local = await proxy(request(CLIMB, NAVIGATE));
  assert.equal(local.status, 307);
  assert.equal(new URL(local.headers.get('location') ?? '').pathname, '/auth/keystatic');
  const admin = await inProduction(() => proxy(onAdmin(CLIMB, NAVIGATE)));
  assert.equal(admin.status, 307);
  // Out of the login's passthrough into the editor: gated, not passed.
  const fromLogin = await inProduction(() =>
    proxy(onAdmin('/auth/keystatic/..%2F..%2Fkeystatic', NAVIGATE))
  );
  assert.equal(fromLogin.status, 307);
});

test('other letter cases of the editor are gated and moved too', async () => {
  const page = await inProduction(() => proxy(onSite('/Keystatic/zz', NAVIGATE)));
  assert.equal(page.status, 308);
  const api = await inProduction(() => proxy(onSite('/api/KEYSTATIC/zz', {}, 'POST')));
  assert.equal(api.status, 404);
  const local = await proxy(request('/Keystatic', NAVIGATE));
  assert.equal(local.status, 307);
});

test('site host in production: a move keeps Keystatic’s own %2F', async () => {
  const path = '/keystatic/branch/feat%2Fx/collection/quotes';
  const res = await inProduction(() => proxy(onSite(path, NAVIGATE)));
  assert.equal(res.headers.get('location'), `${ADMIN_URL}${path}`);
});

test('outside production an encoded dashboard path goes to its canonical spelling', async () => {
  const res = await proxy(request('/%64ashboard/analytics', NAVIGATE));
  assert.equal(res.status, 308);
  assert.equal(
    new URL(res.headers.get('location') ?? '').pathname,
    '/dashboard/analytics'
  );
});

test('an encoded public path passes untouched; a malformed one is refused', async () => {
  const ok = await inProduction(() => proxy(onSite('/%62log', NAVIGATE)));
  assert.equal(ok.headers.get('x-middleware-next'), '1');
  const bad = await inProduction(() => proxy(onSite('/%E0%A4%A', NAVIGATE)));
  assert.equal(bad.status, 400);
});
