// Covers the static headers, redirects and rewrites in next.config.mjs as Next
// itself loads and matches them: the CMS gets the same Permissions-Policy as
// the public site, and the diary host gets its own off-the-record set.
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import nextConfig from '../next.config.mjs';
import { ADMIN_HOST, DIARY_HOST, SITE_HOST } from '@/lib/constants';

const require = createRequire(import.meta.url);
const { default: loadCustomRoutes } = require('next/dist/lib/load-custom-routes.js');
const { buildCustomRoute } = require('next/dist/server/lib/router-utils/filesystem.js');
const { matchHas } = require('next/dist/shared/lib/router/utils/prepare-destination.js');

type Condition = { type: string; key?: string; value?: string };
type CustomRoute = {
  source: string;
  has?: Condition[];
  missing?: Condition[];
  match: (pathname: string) => false | Record<string, string>;
};
type HeaderRoute = CustomRoute & { headers: { key: string; value: string }[] };
type RewriteRoute = CustomRoute & { destination: string };

/** True when `route` applies to `pathname` requested on `host`, as Next decides it. */
function applies(route: CustomRoute, pathname: string, host: string): boolean {
  if (!route.match(pathname)) return false;
  return Boolean(matchHas({ headers: { host } }, {}, route.has, route.missing));
}

/** The headers Next sets on a response for `pathname`; later routes win. */
async function headersFor(
  pathname: string,
  host = 'example.test'
): Promise<Map<string, string>> {
  const { headers } = await loadCustomRoutes({ ...nextConfig });
  const routes: HeaderRoute[] = headers.map((r: object) =>
    buildCustomRoute('header', r, '', false)
  );
  const out = new Map<string, string>();
  for (const route of routes) {
    if (!applies(route, pathname, host)) continue;
    for (const { key, value } of route.headers) out.set(key.toLowerCase(), value);
  }
  return out;
}

/** The site's own PostHog project, as the deployment names it. */
const PROJECT = 'phc_abc123';

beforeEach(() => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = PROJECT;
});

afterEach(() => {
  delete process.env.NEXT_PUBLIC_POSTHOG_KEY;
  delete process.env.VERCEL_ENV;
});

test('the CMS carries the same Permissions-Policy as the public site', async () => {
  const policy = (await headersFor('/')).get('permissions-policy');
  assert.ok(policy?.includes('camera=()'));
  for (const path of ['/keystatic', '/keystatic/branch/main']) {
    assert.equal((await headersFor(path)).get('permissions-policy'), policy, path);
  }
});

const SITE_PERMISSIONS =
  'camera=(), microphone=(), geolocation=(), interest-cohort=(), browsing-topics=(), payment=(), usb=()';
const DIARY_PERMISSIONS =
  'camera=(self), microphone=(self), geolocation=(), interest-cohort=(), browsing-topics=(), payment=(), usb=()';

test('the camera and microphone open on the diary host alone', async () => {
  for (const host of [SITE_HOST, 'example.test']) {
    for (const path of ['/', '/record', '/keystatic']) {
      assert.equal(
        (await headersFor(path, host)).get('permissions-policy'),
        SITE_PERMISSIONS,
        `${host}${path}`
      );
    }
  }
  for (const host of [DIARY_HOST, 'diary.localhost:3000']) {
    for (const path of ['/', '/record', '/api/diary/files/x']) {
      assert.equal(
        (await headersFor(path, host)).get('permissions-policy'),
        DIARY_PERMISSIONS,
        `${host}${path}`
      );
    }
  }
});

test('every page isolates its browsing context from cross-origin openers', async () => {
  for (const path of ['/', '/blog/x', '/whisper', '/keystatic', '/auth/keystatic']) {
    assert.equal(
      (await headersFor(path)).get('cross-origin-opener-policy'),
      'same-origin',
      path
    );
  }
});

test('the diary host is off the record and gets no static CSP', async () => {
  for (const host of [DIARY_HOST, 'diary.localhost:3000']) {
    for (const path of [
      '/',
      '/robots.txt',
      '/_next/static/chunks/a.js',
      '/api/diary/x',
    ]) {
      const headers = await headersFor(path, host);
      assert.equal(headers.get('x-robots-tag'), 'noindex, nofollow, noarchive', path);
      assert.equal(headers.get('referrer-policy'), 'no-referrer', path);
      assert.equal(headers.get('x-frame-options'), 'DENY', path);
      assert.equal(headers.get('cross-origin-opener-policy'), 'same-origin', path);
      // proxy.ts owns the diary's CSP; a second, static one would be intersected
      // with the nonce policy and break it.
      assert.equal(headers.get('content-security-policy'), undefined, path);
    }
  }
});

test('the public site keeps its own CSP and no robots header', async () => {
  const headers = await headersFor('/', SITE_HOST);
  assert.match(headers.get('content-security-policy') ?? '', /default-src 'self'/);
  assert.equal(headers.get('x-robots-tag'), undefined);
  assert.equal(headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
});

test('production redirects stray hosts to the site, never the site or the diary', async () => {
  process.env.VERCEL_ENV = 'production';
  const { redirects } = await loadCustomRoutes({ ...nextConfig });
  const hostRule = redirects
    .map((r: object) => buildCustomRoute('redirect', r, '', false) as CustomRoute)
    .find((r: CustomRoute) => r.missing?.some((m) => m.type === 'host'));
  assert.ok(hostRule, 'production host redirect');
  assert.equal(applies(hostRule, '/', SITE_HOST), false);
  assert.equal(applies(hostRule, '/', DIARY_HOST), false);
  assert.equal(applies(hostRule, '/', ADMIN_HOST), false);
  assert.equal(applies(hostRule, '/', 'x.vercel.app'), true);
  assert.equal(applies(hostRule, '/', `x${DIARY_HOST}`), true);
  assert.equal(applies(hostRule, '/', `x${ADMIN_HOST}`), true);
});

test('the admin host gets its own static set and no static CSP', async () => {
  for (const path of [
    '/',
    '/dashboard',
    '/keystatic',
    '/auth/keystatic',
    '/robots.txt',
    '/_next/static/chunks/a.js',
  ]) {
    const headers = await headersFor(path, ADMIN_HOST);
    assert.equal(headers.get('x-robots-tag'), 'noindex, nofollow', path);
    assert.equal(headers.get('referrer-policy'), 'same-origin', path);
    assert.equal(headers.get('x-frame-options'), 'SAMEORIGIN', path);
    assert.equal(headers.get('x-content-type-options'), 'nosniff', path);
    assert.equal(headers.get('cross-origin-opener-policy'), 'same-origin', path);
    assert.equal(headers.get('permissions-policy'), SITE_PERMISSIONS, path);
    // proxy.ts owns the admin host's CSP; a second one would break the nonce.
    assert.equal(headers.get('content-security-policy'), undefined, path);
  }
});

test('the dashboard gets its CSP from proxy.ts, never the static public one', async () => {
  for (const host of [SITE_HOST, 'example.test']) {
    for (const path of ['/dashboard', '/dashboard/analytics/x', '/api/dashboard/any']) {
      const headers = await headersFor(path, host);
      assert.equal(headers.get('content-security-policy'), undefined, `${host}${path}`);
      assert.equal(headers.get('x-frame-options'), 'DENY', `${host}${path}`);
      assert.equal(headers.get('permissions-policy'), SITE_PERMISSIONS, `${host}${path}`);
    }
  }
  // Pages that merely start with the word keep the public policy.
  assert.match(
    (await headersFor('/dashboards', SITE_HOST)).get('content-security-policy') ?? '',
    /default-src 'self'/
  );
});

test('on the admin host, and only there, `/` is the dashboard before any file route', async () => {
  const { rewrites } = await loadCustomRoutes({ ...nextConfig });
  const before: RewriteRoute[] = rewrites.beforeFiles.map((r: object) =>
    buildCustomRoute('rewrite', r, '', false)
  );
  const home = before.filter((r) => r.destination === '/dashboard');
  assert.equal(home.length, 1);
  assert.equal(applies(home[0], '/', ADMIN_HOST), true);
  assert.equal(applies(home[0], '/blog', ADMIN_HOST), false);
  for (const host of [SITE_HOST, DIARY_HOST, `x${ADMIN_HOST}`, 'localhost:3000']) {
    assert.equal(applies(home[0], '/', host), false, host);
  }
});

test('the PostHog proxy does not exist on the admin host', async () => {
  const { rewrites } = await loadCustomRoutes({ ...nextConfig });
  const tracking = [...rewrites.beforeFiles, ...rewrites.afterFiles, ...rewrites.fallback]
    .map((r: object) => buildCustomRoute('rewrite', r, '', false) as CustomRoute)
    .filter((r) => r.source.startsWith('/mx'));
  assert.equal(tracking.length, 2);
  for (const path of ['/mx/e/', '/mx/static/array.js']) {
    assert.equal(
      tracking.some((r) => applies(r, path, ADMIN_HOST)),
      false,
      path
    );
  }
});

test('PostHog is proxied under /mx, assets first, and the old /ingest is gone', async () => {
  const { rewrites } = await loadCustomRoutes({ ...nextConfig });
  const after: RewriteRoute[] = rewrites.afterFiles.map((r: object) =>
    buildCustomRoute('rewrite', r, '', false)
  );
  const first = (path: string) => after.find((r) => applies(r, path, SITE_HOST));
  assert.equal(
    first('/mx/static/recorder.js')?.destination,
    'https://us-assets.i.posthog.com/static/:path*'
  );
  for (const path of ['/ingest/e/', '/ingest/static/array.js']) {
    assert.equal(first(path), undefined, path);
  }
});

test('only the paths posthog-js sends to are forwarded; the rest of PostHog is not', async () => {
  const { rewrites } = await loadCustomRoutes({ ...nextConfig });
  const all: RewriteRoute[] = [
    ...rewrites.beforeFiles,
    ...rewrites.afterFiles,
    ...rewrites.fallback,
  ].map((r: object) => buildCustomRoute('rewrite', r, '', false));
  const forwarded = (path: string) => all.find((r) => applies(r, path, SITE_HOST));
  for (const path of [
    '/mx/e/',
    '/mx/i/v0/e/',
    '/mx/flags/',
    '/mx/s/',
    '/mx/i/v1/logs',
    '/mx/i/v1/metrics',
    '/mx/array/phc_abc123/config.js',
  ]) {
    const route = forwarded(path);
    assert.equal(route?.destination, 'https://us.i.posthog.com/:path', path);
    // The upstream path is the one the script asked for.
    const params = route?.match(path);
    assert.equal(params && `/${params.path}`, path.slice('/mx'.length), path);
  }
  for (const path of [
    '/mx/api/projects/',
    '/mx/api/projects/1/insights/',
    '/mx/api/surveys/',
    '/mx/decide/',
    '/mx/batch/',
    '/mx/capture/',
    '/mx/e',
    '/mx/e/x',
    '/mx/s/../api/projects/',
    '/mx/flags/x',
    '/mx/i/v1/logs/x',
    '/mx/array/phc_abc123/config/x',
    '/mx/array/a/b/config.js',
    '/mx/',
    '/mx',
  ]) {
    assert.equal(forwarded(path), undefined, path);
  }
});

test('the config script is forwarded for the site’s own project only', async () => {
  const forwarded = async (path: string) => {
    const { rewrites } = await loadCustomRoutes({ ...nextConfig });
    return [...rewrites.beforeFiles, ...rewrites.afterFiles, ...rewrites.fallback].some(
      (r: object) => applies(buildCustomRoute('rewrite', r, '', false), path, SITE_HOST)
    );
  };
  assert.equal(await forwarded(`/mx/array/${PROJECT}/config.js`), true);
  for (const other of ['phc_someone_else', `${PROJECT}x`, `x${PROJECT}`]) {
    assert.equal(await forwarded(`/mx/array/${other}/config.js`), false, other);
  }
  // No project: no config script at all, and the event paths as they were.
  delete process.env.NEXT_PUBLIC_POSTHOG_KEY;
  for (const token of [PROJECT, 'undefined']) {
    assert.equal(await forwarded(`/mx/array/${token}/config.js`), false, token);
  }
  assert.equal(await forwarded('/mx/e/'), true);
});

test('the remote config is left to its own route, which no rewrite shadows', async () => {
  // afterFiles rewrites are tried before dynamic routes, so a catch-all over
  // /mx/array/<token>/config would send it straight to PostHog.
  const { rewrites } = await loadCustomRoutes({ ...nextConfig });
  const all: CustomRoute[] = [
    ...rewrites.beforeFiles,
    ...rewrites.afterFiles,
    ...rewrites.fallback,
  ].map((r: object) => buildCustomRoute('rewrite', r, '', false));
  for (const path of ['/mx/array/phc_abc123/config', '/mx/array/phc_abc123/config/']) {
    assert.equal(
      all.some((r) => applies(r, path, SITE_HOST)),
      false,
      path
    );
  }
  // Only that exact path: the script version still goes out.
  assert.ok(all.some((r) => applies(r, '/mx/array/phc_abc123/config.js', SITE_HOST)));
});

test('the PostHog proxy does not exist on the diary host', async () => {
  const { rewrites } = await loadCustomRoutes({ ...nextConfig });
  const all = [...rewrites.beforeFiles, ...rewrites.afterFiles, ...rewrites.fallback].map(
    (r: object) => buildCustomRoute('rewrite', r, '', false) as CustomRoute
  );
  const tracking = all.filter((r) => r.source.startsWith('/mx'));
  assert.equal(tracking.length, 2);
  for (const path of ['/mx/e/', '/mx/static/array.js']) {
    assert.ok(
      tracking.some((r) => applies(r, path, SITE_HOST)),
      `${path} proxied on the site`
    );
    for (const host of [DIARY_HOST, 'diary.localhost:3000']) {
      assert.equal(
        tracking.some((r) => applies(r, path, host)),
        false,
        `${path} on ${host}`
      );
    }
  }
});

test('on the diary host, and only there, `/` is the diary page before any file route', async () => {
  const { rewrites } = await loadCustomRoutes({ ...nextConfig });
  const before: RewriteRoute[] = rewrites.beforeFiles.map((r: object) =>
    buildCustomRoute('rewrite', r, '', false)
  );
  const diary = before.filter((r) => r.destination === '/diary');
  assert.equal(diary.length, 1);
  for (const host of [DIARY_HOST, 'diary.localhost:3000']) {
    assert.equal(applies(diary[0], '/', host), true, host);
    assert.equal(applies(diary[0], '/blog', host), false, host);
  }
  assert.equal(applies(diary[0], '/', SITE_HOST), false);
  assert.equal(applies(diary[0], '/', `x${DIARY_HOST}`), false);
});

test('on the diary host, and only there, `/record` is the record page', async () => {
  const { rewrites } = await loadCustomRoutes({ ...nextConfig });
  const all: RewriteRoute[] = [
    ...rewrites.beforeFiles,
    ...rewrites.afterFiles,
    ...rewrites.fallback,
  ].map((r: object) => buildCustomRoute('rewrite', r, '', false));
  const record = rewrites.beforeFiles
    .map((r: object) => buildCustomRoute('rewrite', r, '', false) as RewriteRoute)
    .filter((r: RewriteRoute) => r.destination === '/diary/record');
  assert.equal(record.length, 1);
  for (const host of [DIARY_HOST, 'diary.localhost:3000']) {
    assert.equal(applies(record[0], '/record', host), true, host);
    assert.equal(applies(record[0], '/record/x', host), false, host);
    assert.equal(applies(record[0], '/', host), false, host);
  }
  for (const host of [SITE_HOST, `x${DIARY_HOST}`]) {
    assert.equal(
      all.some((r) => applies(r, '/record', host)),
      false,
      `${host}/record is rewritten`
    );
  }
});
