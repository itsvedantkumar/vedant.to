// Covers proxy.ts: the /keystatic gate (which paths it runs on, and what it
// answers for each kind of caller; the only credential it accepts is a passkey
// session cookie, and it decides without any network call), and the visitor
// id every public page load carries, with the server's own page view.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { NextFetchEvent, NextRequest as Req } from 'next/server';
import { stub } from '@/tests/alias-hook.mjs';
import { limiter } from '@/tests/fakes/ratelimit';
import { setRedis } from '@/tests/fakes/redis';

// Redis is made truthy and the limiter counts its calls, so "no limiter work"
// below is measured with a limiter that would have run. It counts every
// address's first page view of the hour, so the page-view cap never bites here;
// it knows no network or owner address and takes any owner address it is
// given, and its network lookups are spent for the day, so the page view's
// labels never reach proxycheck.
stub('@upstash/ratelimit', '@/tests/fakes/ratelimit');
stub('@/lib/redis', '@/tests/fakes/redis');
/** The session epoch Redis holds; null reads as 0, 'down' fails the read. */
let epoch: number | null | 'down' = null;
/** Keys written with `set`, and keys read with `get`, in order. */
const written: string[] = [];
const reads: string[] = [];
setRedis({
  incr: async () => 1,
  incrby: async () => 1_000_000,
  expire: async () => 1,
  get: async (key: string) => {
    reads.push(key);
    if (key !== 'ks:session:epoch') return null;
    if (epoch === 'down') throw new Error('redis down');
    return epoch;
  },
  mget: async (...keys: string[]) => keys.map(() => null),
  set: async (key: string) => {
    written.push(key);
    return 'OK';
  },
});

const SECRET = 'test-session-secret-at-least-32-chars!!';
process.env.KEYSTATIC_SESSION_SECRET = SECRET;

// Dynamic, not static: the stubs above have to be in place before these
// modules (and their imports) load, and static imports are hoisted above them.
const { proxy: runProxy, config } = await import('@/proxy');
const { NextRequest } = await import('next/server');
const { unstable_doesMiddlewareMatch } = await import('next/experimental/testing/server');
const { SESSION_COOKIE, bytesToB64Url, signOwnerMark, signSession, verifyOwnerMark } =
  await import('@/lib/auth/session');
const { OWNER_COOKIE } = await import('@/lib/analytics');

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

/** Work the proxy handed to waitUntil, not yet settled. */
const waiting: Promise<unknown>[] = [];

/** Runs the proxy with an event that keeps what it is asked to wait for. */
function proxy(req: Req) {
  const event = { waitUntil: (p: Promise<unknown>) => void waiting.push(p) };
  return runProxy(req, event as unknown as NextFetchEvent);
}

/** Settles the proxy's background work, as the platform would after the response. */
async function settled(): Promise<void> {
  await Promise.all(waiting.splice(0));
}

test('matcher runs on the admin paths, public pages and tracking, never on assets or APIs', () => {
  const matches = (url: string, headers: Record<string, string> = {}) =>
    unstable_doesMiddlewareMatch({ config, nextConfig: {}, url, headers });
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
  // Public pages, for the visitor id.
  for (const url of ['/', '/blog', '/blog/some-post', '/quotes', '/whisper']) {
    assert.equal(matches(url), true, url);
  }
  // PostHog's proxy, for the cookies it must not carry.
  for (const url of ['/mx/e/', '/mx/static/array.js', '/mx/array/phc_x/config.js']) {
    assert.equal(matches(url), true, url);
  }
  for (const url of [
    '/api/whisper',
    '/_next/static/chunks/a.js',
    '/_next/image',
    '/images/a.png',
    '/.well-known/security.txt',
    '/rss.xml',
    '/robots.txt',
    '/favicon.ico',
    '/icon.png',
  ]) {
    assert.equal(matches(url), false, url);
  }
  // Social-card images (app/og) are fetched by link previews, not read.
  for (const url of ['/og', '/og/', '/og/blog/some-post']) {
    assert.equal(matches(url), false, url);
  }
  for (const url of ['/ogre', '/blog/og', '/og-x']) {
    assert.equal(matches(url), true, url);
  }
  // A router or browser prefetch is not a reader on the page.
  assert.equal(matches('/blog', { 'next-router-prefetch': '1' }), false);
  assert.equal(matches('/blog', { purpose: 'prefetch' }), false);
});

test('a request on its way to PostHog carries no cookie, and every other header', async () => {
  const session = await signSession({ m: 'passkey', cid: 'abc' }, SECRET);
  const sent = {
    cookie: `${SESSION_COOKIE}=${session}; ${OWNER_COOKIE}=mark; vid=x`,
    'content-type': 'text/plain',
    'user-agent': 'a-browser',
  };
  for (const [path, method, extra] of [
    ['/mx/e/?ip=0', 'POST', {}],
    ['/mx/s/', 'POST', {}],
    ['/mx/static/array.js', 'GET', {}],
    // Opened as a page, or in a spelling the router reads as the same path.
    ['/mx/static/array.js', 'GET', NAVIGATE],
    ['/%6Dx/e/', 'POST', {}],
    ['/MX/e/', 'POST', {}],
  ] as const) {
    for (const env of [undefined, 'production']) {
      if (env) process.env.VERCEL_ENV = env;
      try {
        const res = await proxy(request(path, { ...sent, ...extra }, method));
        assert.equal(res.headers.get('x-middleware-next'), '1', path);
        assert.deepEqual(res.headers.getSetCookie(), [], path);
        // Next replaces the request's headers with exactly the ones named here.
        const kept = res.headers.get('x-middleware-override-headers')?.split(',') ?? [];
        assert.equal(kept.includes('cookie'), false, path);
        for (const name of ['content-type', 'user-agent', 'x-vercel-forwarded-for']) {
          assert.ok(kept.includes(name), `${path}: ${name}`);
        }
      } finally {
        delete process.env.VERCEL_ENV;
      }
    }
  }
});

test('a tracking prefix in front of a gated path does not skip the gate', async () => {
  const res = await proxy(request('/mx/..%2Fdashboard', { accept: '*/*' }));
  assert.equal(res.status, 401);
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
    for (const url of ['/', '/robots.txt', '/api/diary/entries', '/mx/e', '/blog']) {
      assert.equal(matches(url, host), true, `${host}${url}`);
    }
    assert.equal(matches('/_next/static/chunks/a.js', host), false, host);
  }
  assert.equal(matches('/robots.txt', SITE_HOST), false);
  assert.equal(matches('/api/diary/entries', SITE_HOST), false);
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
    '/mx/e',
    '/mx/static/array.js',
    '/mx/array/phc_x/config',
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
  for (const url of ['/', '/robots.txt', '/blog', '/mx/e', '/auth/keystatic']) {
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

/** The owner mark a response sets, or null. */
function ownerMarkSet(res: Response): string | null {
  const line = res.headers.getSetCookie().find((c) => c.startsWith(`${OWNER_COOKIE}=`));
  return line ? line.slice(OWNER_COOKIE.length + 1).split(';')[0] : null;
}

// A browser signed in before owner marks existed, or whose mark was lost, gets
// one on its next admin page: without it, its visits count as a visitor's.
test('admin host: a current session without an owner mark gets one on a page load', async () => {
  epoch = null;
  written.length = 0;
  const cookie = await signSession({ m: 'passkey', cid: 'abc', ep: 0 }, SECRET);
  for (const path of ['/', '/dashboard/analytics', '/keystatic']) {
    const res = await inProduction(() =>
      proxy(onAdmin(path, { ...NAVIGATE, cookie: `${SESSION_COOKIE}=${cookie}` }))
    );
    assert.equal(res.headers.get('x-middleware-next'), '1', path);
    const mark = ownerMarkSet(res);
    assert.equal(await verifyOwnerMark(mark ?? undefined, SECRET), true, path);
    assert.match(
      res.headers.getSetCookie().find((c) => c.startsWith(`${OWNER_COOKIE}=`)) ?? '',
      /; HttpOnly/,
      path
    );
  }
  assert.deepEqual(
    written.filter((k) => k.startsWith('visitors:owner-line:')),
    Array(3).fill('visitors:owner-line:1.2.3.4')
  );
});

test('admin host: no new owner mark for a browser that has one, an API call, or a revoked session', async () => {
  const current = await signSession({ m: 'passkey', cid: 'abc', ep: 0 }, SECRET);
  const mark = await signOwnerMark(SECRET);
  const cases: [string, () => Req][] = [
    [
      'already marked',
      () =>
        onAdmin('/dashboard', {
          ...NAVIGATE,
          cookie: `${SESSION_COOKIE}=${current}; ${OWNER_COOKIE}=${mark}`,
        }),
    ],
    [
      'API call',
      () =>
        onAdmin('/api/dashboard/any', { cookie: `${SESSION_COOKIE}=${current}` }, 'POST'),
    ],
    ['no session', () => onAdmin('/dashboard', NAVIGATE)],
    [
      'login page',
      () =>
        onAdmin('/auth/keystatic', {
          ...NAVIGATE,
          cookie: `${SESSION_COOKIE}=${current}`,
        }),
    ],
    [
      'auth API opened as a page',
      () =>
        onAdmin('/api/auth/status', {
          ...NAVIGATE,
          cookie: `${SESSION_COOKIE}=${current}`,
        }),
    ],
  ];
  for (const [label, req] of cases) {
    epoch = null;
    written.length = 0;
    reads.length = 0;
    const res = await inProduction(() => proxy(req()));
    assert.equal(ownerMarkSet(res), null, label);
    assert.deepEqual(written, [], label);
    // A marked browser costs an HMAC check, never a Redis read.
    if (label === 'already marked') assert.deepEqual(reads, [], label);
  }
  // A session token in the mark's cookie is not a mark: the browser gets a real one.
  const swapped = await inProduction(() =>
    proxy(
      onAdmin('/dashboard', {
        ...NAVIGATE,
        cookie: `${SESSION_COOKIE}=${current}; ${OWNER_COOKIE}=${current}`,
      })
    )
  );
  assert.equal(await verifyOwnerMark(ownerMarkSet(swapped) ?? undefined, SECRET), true);
  // A production build, where an unreadable epoch refuses rather than passes.
  const nodeEnv = process.env.NODE_ENV;
  Object.assign(process.env, { NODE_ENV: 'production' });
  try {
    for (const [label, state] of [
      ['revoked by a later sign-out', 1],
      ['epoch unreadable', 'down'],
    ] as const) {
      epoch = state;
      written.length = 0;
      const res = await inProduction(() =>
        proxy(
          onAdmin('/dashboard', { ...NAVIGATE, cookie: `${SESSION_COOKIE}=${current}` })
        )
      );
      assert.equal(ownerMarkSet(res), null, label);
      assert.deepEqual(written, [], label);
    }
  } finally {
    Object.assign(process.env, { NODE_ENV: nodeEnv });
    epoch = null;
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
    '/mx/x',
    '/mx/static/array.js',
    '/mx/array/phc_x/config',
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
  for (const url of ['/rss.xml', '/_next/static/%61.js']) {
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

test('a canonical spelling never starts with two slashes', async () => {
  // Next sends a same-host Location without its origin, so a path that starts
  // with two slashes would name another host.
  const tail = 'other.example/x%2F..%2F..%2F..%2F..%2F%64ashboard';
  for (const path of [`//${tail}`, `///${tail}`, `/.//${tail}`, `/a/..//${tail}`]) {
    for (const send of [
      () => inProduction(() => proxy(onAdmin(path, NAVIGATE))),
      () => proxy(request(path, NAVIGATE)),
    ]) {
      const res = await send();
      assert.equal(res.status, 308, path);
      const to = new URL(res.headers.get('location') ?? '');
      assert.equal(to.pathname, `/${tail.replace('%64', 'd')}`, path);
    }
  }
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

// --- the visitor id and the server's page view ----------------------------------

const TOKEN = 'phc_proxy_test_token';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const KNOWN = '0193f3a4-5b6c-7d8e-9f01-23456789abcd';
const CHROME =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';
/** A reader's browser loading a page. */
const PAGE = { ...NAVIGATE, 'user-agent': CHROME, 'sec-fetch-dest': 'document' };

/** The ids the server page views carried, in the order they were sent. */
function capturing(t: TestContext, respond?: () => Promise<Response>) {
  const sent: {
    id: string;
    first: boolean;
    ip?: string;
    body: string;
    properties: Record<string, unknown>;
  }[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = String(init.body);
    const [{ properties }] = JSON.parse(body).batch;
    sent.push({
      id: properties.distinct_id,
      first: properties.first_load,
      ip: properties.$ip,
      body,
      properties,
    });
    return respond ? respond() : Response.json({ status: 'Ok' });
  });
  return sent;
}

/** Runs `fn` as the production deploy with PostHog on, where page views are sent. */
async function tracked<T>(fn: () => Promise<T>): Promise<T> {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  try {
    return await inProduction(fn);
  } finally {
    delete process.env.NEXT_PUBLIC_POSTHOG_KEY;
  }
}

/** The id a response's visitor cookie carries, after checking the cookie's shape on the site host. */
function siteCookieId(res: Response): string {
  const [cookie, ...rest] = res.headers
    .getSetCookie()
    .filter((c) => c.startsWith('vid='));
  assert.equal(rest.length, 0);
  const id = cookie?.match(/^vid=([^;]+);/)?.[1] ?? '';
  assert.equal(
    cookie,
    `vid=${id}; Domain=${SITE_HOST}; Path=/; Max-Age=34560000; SameSite=Lax; Secure`
  );
  return id;
}

test('a first page load gets a new 400-day id and one server page view under it', async (t) => {
  const sent = capturing(t);
  const first = await tracked(() => proxy(onSite('/quotes', PAGE)));
  const second = await tracked(() => proxy(onSite('/quotes', PAGE)));
  assert.equal(first.headers.get('x-middleware-next'), '1');
  const [a, b] = [siteCookieId(first), siteCookieId(second)];
  assert.match(a, UUID);
  assert.notEqual(a, b);
  await settled();
  assert.deepEqual(
    sent.map(({ id, first: isFirst, ip }) => ({ id, isFirst, ip })),
    [
      { id: a, isFirst: true, ip: '1.2.3.4' },
      { id: b, isFirst: true, ip: '1.2.3.4' },
    ]
  );
});

/** The `vd` lines a response set. */
const didCookies = (res: Response) =>
  res.headers.getSetCookie().filter((c) => c.startsWith('vd='));

test('what the reader did: a first load nothing, a return visit stayed, a report’s level kept', async (t) => {
  const sent = capturing(t);
  const cases: [string, string, string, boolean, string[]][] = [
    // [label, cookie, did sent, scripted, vd set]
    ['first load', '', '', false, []],
    ['return visit, no script', `vid=${KNOWN}`, 's', false, []],
    [
      'return visit, script reported nothing yet',
      `vid=${KNOWN}; vd=0`,
      's',
      true,
      [
        `vd=s; Domain=${SITE_HOST}; Path=/; Max-Age=34560000; SameSite=Lax; Secure; HttpOnly`,
      ],
    ],
    ['first load, script said stayed', 'vd=s', 's', true, []],
    ['return visit after a click', `vid=${KNOWN}; vd=c`, 'c', true, []],
    ['first load, script said nothing', 'vd=0', '', true, []],
    ['a malformed level is no report', `vid=${KNOWN}; vd=x`, 's', false, []],
  ];
  for (const [label, cookie, , , setDid] of cases) {
    const res = await tracked(() =>
      proxy(onSite('/', cookie ? { ...PAGE, cookie } : PAGE))
    );
    // One at a time: a labelled page view takes longer to send than one without.
    await settled();
    assert.deepEqual(didCookies(res), setDid, label);
  }
  assert.deepEqual(
    sent.map(({ properties }) => [properties.did, properties.scripted]),
    cases.map(([, , did, scripted]) => [did, scripted])
  );
});

test('a load that brings a valid id marks the browser returned, once', async (t) => {
  capturing(t);
  const MARK = `vr=1; Domain=${SITE_HOST}; Path=/; Max-Age=34560000; SameSite=Lax; Secure; HttpOnly`;
  const cases: [string, string, string[]][] = [
    // [label, cookie, vr set]
    ['first load', '', []],
    ['a malformed id is no return', `vid=${KNOWN.toUpperCase()}`, []],
    [
      'an adopted PostHog id is no return',
      `ph_${TOKEN}_posthog=${encodeURIComponent(JSON.stringify({ distinct_id: KNOWN }))}`,
      [],
    ],
    ['return visit', `vid=${KNOWN}`, [MARK]],
    ['return visit after a report', `vid=${KNOWN}; vd=0`, [MARK]],
    ['already marked', `vid=${KNOWN}; vr=1`, []],
  ];
  for (const [label, cookie, mark] of cases) {
    const res = await tracked(() =>
      proxy(onSite('/', cookie ? { ...PAGE, cookie } : PAGE))
    );
    await settled();
    assert.deepEqual(
      res.headers.getSetCookie().filter((c) => c.startsWith('vr=')),
      mark,
      label
    );
  }
});

test('the owner’s signed mark labels his page view yours; a made-up one does not', async (t) => {
  const sent = capturing(t);
  const mark = await signOwnerMark(SECRET);
  for (const own of [mark, '1', await signSession({ m: 'passkey' }, SECRET)]) {
    await tracked(() =>
      proxy(onSite('/', { ...PAGE, cookie: `vid=${KNOWN}; own=${own}` }))
    );
    await settled();
  }
  assert.deepEqual(
    sent.map(({ properties }) => properties.kind),
    ['you', 'reader', 'reader']
  );
});

test('a valid visitor cookie is kept and renewed', async (t) => {
  const sent = capturing(t);
  const res = await tracked(() =>
    proxy(onSite('/blog', { ...PAGE, cookie: `a=1; vid=${KNOWN}` }))
  );
  assert.equal(siteCookieId(res), KNOWN);
  await settled();
  assert.deepEqual(
    sent.map(({ id, first }) => [id, first]),
    [[KNOWN, false]]
  );
});

test('a malformed visitor cookie is replaced', async (t) => {
  capturing(t);
  for (const bad of [KNOWN.toUpperCase(), 'x', `${KNOWN}0`, '%3Cscript%3E']) {
    const res = await tracked(() =>
      proxy(onSite('/', { ...PAGE, cookie: `vid=${bad}` }))
    );
    const id = siteCookieId(res);
    assert.match(id, UUID, bad);
  }
  await settled();
});

test('a reader PostHog already knows keeps that id; a broken PostHog cookie is ignored', async (t) => {
  const sent = capturing(t);
  const ph = `ph_${TOKEN}_posthog`;
  const known = await tracked(() =>
    proxy(
      onSite('/', {
        ...PAGE,
        cookie: `${ph}=${encodeURIComponent(JSON.stringify({ distinct_id: KNOWN }))}`,
      })
    )
  );
  assert.equal(siteCookieId(known), KNOWN);
  for (const value of [
    '%7Bnot-json',
    encodeURIComponent(JSON.stringify({ distinct_id: KNOWN, pad: 'x'.repeat(4096) })),
  ]) {
    const res = await tracked(() =>
      proxy(onSite('/', { ...PAGE, cookie: `${ph}=${value}` }))
    );
    assert.notEqual(siteCookieId(res), KNOWN);
  }
  await settled();
  // Adopted on this request: the server cookie is new, so this is a first load.
  assert.deepEqual(sent[0], { ...sent[0], id: KNOWN, first: true });
});

test('prefetches, router fetches, assets, APIs, untracked pages and other methods get no id and send nothing', async (t) => {
  const sent = capturing(t);
  const cases: [string, Req][] = [
    [
      'speculative prerender',
      onSite('/blog', { ...PAGE, 'sec-purpose': 'prefetch;prerender' }),
    ],
    ['prefetch', onSite('/blog', { ...PAGE, 'sec-purpose': 'prefetch' })],
    [
      'router fetch',
      onSite('/blog', {
        'user-agent': CHROME,
        rsc: '1',
        'next-router-state-tree': '%5B%22%22%5D',
        accept: '*/*',
        'sec-fetch-mode': 'cors',
      }),
    ],
    [
      'asset',
      onSite('/images/a.png', { 'user-agent': CHROME, accept: 'image/avif,*/*' }),
    ],
    ['api', onSite('/api/whisper', PAGE)],
    ['encoded api', onSite('/%61pi/whisper', PAGE)],
    ['whisper', onSite('/whisper', PAGE)],
    ['head', onSite('/blog', PAGE, 'HEAD')],
    ['post', onSite('/blog', PAGE, 'POST')],
  ];
  for (const [label, req] of cases) {
    const res = await tracked(() => proxy(req));
    assert.deepEqual(res.headers.getSetCookie(), [], label);
  }
  await settled();
  assert.deepEqual(sent, []);
});

test('the dashboard, the diary host and the admin host never get an id', async (t) => {
  const sent = capturing(t);
  const cookie = await signSession({ m: 'passkey', cid: 'abc' }, SECRET);
  const signedIn = { ...PAGE, cookie: `${SESSION_COOKIE}=${cookie}` };
  const cases: [string, () => Promise<Response>][] = [
    ['dashboard on the site', () => tracked(() => proxy(onSite('/dashboard', PAGE)))],
    ['dashboard, local', () => proxy(request('/dashboard', signedIn))],
    ['diary', () => tracked(() => proxy(onDiary('/', 'GET', PAGE)))],
    ['admin home', () => tracked(() => proxy(onAdmin('/', signedIn)))],
    ['admin login', () => tracked(() => proxy(onAdmin('/auth/keystatic', PAGE)))],
  ];
  for (const [label, run] of cases) {
    const res = await run();
    assert.equal(
      res.headers.getSetCookie().filter((c) => c.startsWith('vid=')).length,
      0,
      label
    );
  }
  await settled();
  assert.deepEqual(sent, []);
});

test('a preview gets a host-only id and sends nothing; local http drops Secure', async (t) => {
  const sent = capturing(t);
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  process.env.VERCEL_ENV = 'preview';
  try {
    const res = await proxy(onHost('my-branch-abc.vercel.app', '/quotes', PAGE));
    assert.match(
      res.headers.getSetCookie().join('\n'),
      /^vid=[0-9a-f-]{36}; Path=\/; Max-Age=34560000; SameSite=Lax; Secure$/
    );
  } finally {
    delete process.env.VERCEL_ENV;
    delete process.env.NEXT_PUBLIC_POSTHOG_KEY;
  }
  const local = await proxy(request('/quotes', { ...PAGE, host: 'localhost:3000' }));
  assert.match(
    local.headers.getSetCookie().join('\n'),
    /^vid=[0-9a-f-]{36}; Path=\/; Max-Age=34560000; SameSite=Lax$/
  );
  await settled();
  assert.deepEqual(sent, []);
});

test('production without the project token sets the id but sends nothing', async (t) => {
  const sent = capturing(t);
  const res = await inProduction(() => proxy(onSite('/', PAGE)));
  assert.match(siteCookieId(res), UUID);
  await settled();
  assert.deepEqual(sent, []);
});

test('a failed or hanging capture never holds or breaks the page', async (t) => {
  const logged: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => logged.push(args.join(' ')));
  let respond = async (): Promise<Response> => {
    throw new TypeError('fetch failed');
  };
  capturing(t, () => respond());
  const failed = await tracked(() => proxy(onSite('/', PAGE)));
  assert.equal(failed.headers.get('x-middleware-next'), '1');
  assert.match(siteCookieId(failed), UUID);
  await settled();

  // The page is answered while the capture is still in flight; it then times out.
  const hanging = Promise.withResolvers<Response>();
  respond = () => hanging.promise;
  const slow = await tracked(() => proxy(onSite('/', PAGE)));
  assert.match(siteCookieId(slow), UUID);
  assert.equal(waiting.length, 1);
  hanging.reject(new DOMException('timed out', 'TimeoutError'));
  await settled();
  assert.deepEqual(logged, [
    'analytics: server page view not sent (TypeError)',
    'analytics: server page view not sent (TimeoutError)',
  ]);
});

test('an address the client sent is never the reader’s', async (t) => {
  const sent = capturing(t);
  const req = new NextRequest(`https://${SITE_HOST}/`, {
    headers: { host: SITE_HOST, ...PAGE, 'x-forwarded-for': '198.51.100.7' },
  });
  await tracked(() => proxy(req));
  await settled();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].ip, undefined);
  assert.doesNotMatch(sent[0].body, /198\.51\.100\.7/);
});

/** Runs `fn` with the consent switch at `mode`, then restores it. */
async function consenting<T>(mode: string, fn: () => Promise<T>): Promise<T> {
  process.env.NEXT_PUBLIC_ANALYTICS_CONSENT = mode;
  try {
    return await fn();
  } finally {
    delete process.env.NEXT_PUBLIC_ANALYTICS_CONSENT;
  }
}

test('consent on: a reader in Germany is asked first, gets no id and sends nothing', async (t) => {
  const sent = capturing(t);
  const fromDE = { ...PAGE, 'x-vercel-ip-country': 'DE' };
  const asked = await consenting('eu', () => tracked(() => proxy(onSite('/', fromDE))));
  assert.equal(asked.headers.get('x-middleware-next'), '1');
  assert.deepEqual(asked.headers.getSetCookie(), [
    'consent=ask; Path=/; SameSite=Lax; Secure',
  ]);
  // A no is remembered: nothing is set, nothing sent.
  const declined = await consenting('eu', () =>
    tracked(() => proxy(onSite('/', { ...fromDE, cookie: `consent=no; vid=${KNOWN}` })))
  );
  assert.deepEqual(declined.headers.getSetCookie(), []);
  await settled();
  assert.deepEqual(sent, []);
});

test('consent on: a reader who agreed, or one outside Europe, is counted as before', async (t) => {
  const sent = capturing(t);
  const agreed = await consenting('eu', () =>
    tracked(() =>
      proxy(
        onSite('/', {
          ...PAGE,
          'x-vercel-ip-country': 'DE',
          cookie: `consent=yes; vid=${KNOWN}`,
        })
      )
    )
  );
  assert.equal(siteCookieId(agreed), KNOWN);
  const fromIN = await consenting('eu', () =>
    tracked(() => proxy(onSite('/', { ...PAGE, 'x-vercel-ip-country': 'IN' })))
  );
  assert.match(siteCookieId(fromIN), UUID);
  // The page script counts on this mark, never on the id alone.
  const marks = (res: Response) =>
    res.headers.getSetCookie().filter((c) => c.startsWith('consent='));
  assert.deepEqual(marks(fromIN), ['consent=unasked; Path=/; SameSite=Lax; Secure']);
  assert.deepEqual(marks(agreed), []);
  await settled();
  assert.equal(sent.length, 2);
});

test('consent off: a reader in Germany is counted and never asked', async (t) => {
  const sent = capturing(t);
  const res = await consenting('off', () =>
    tracked(() => proxy(onSite('/', { ...PAGE, 'x-vercel-ip-country': 'DE' })))
  );
  assert.match(siteCookieId(res), UUID);
  await settled();
  assert.equal(sent.length, 1);
});
