// Covers the redirects in next.config.mjs as Next itself loads, validates and
// matches them: every URL of the archived Framer blog either still reaches its
// post or lands on the archive, no redirect hides a live page, and production
// answers on one host only. Run against the real content/ and legacy/ trees,
// so migrating a post or adding one keeps being checked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readdirSync } from 'node:fs';
import nextConfig from '../next.config.mjs';
import { LEGACY_URL, SITE_HOST, SITE_URL } from '@/lib/constants';

const require = createRequire(import.meta.url);
const { default: loadCustomRoutes } = require('next/dist/lib/load-custom-routes.js');
const { buildCustomRoute } = require('next/dist/server/lib/router-utils/filesystem.js');
const {
  matchHas,
  prepareDestination,
} = require('next/dist/shared/lib/router/utils/prepare-destination.js');
const { formatUrl } = require('next/dist/shared/lib/router/utils/format-url.js');

type Route = {
  destination: string;
  permanent?: boolean;
  has?: unknown[];
  missing?: unknown[];
  match: (pathname: string) => false | Record<string, string>;
};

const slugs = (dir: string, ext: string) =>
  readdirSync(new URL(`../${dir}/`, import.meta.url))
    .filter((f) => f.endsWith(ext))
    .map((f) => f.slice(0, -ext.length));

const legacySlugs = slugs('legacy/site/blog', '.html');
const postSlugs = new Set(slugs('content/posts', '.mdoc'));

async function loadRedirects(vercelEnv?: string): Promise<Route[]> {
  if (vercelEnv) process.env.VERCEL_ENV = vercelEnv;
  else delete process.env.VERCEL_ENV;
  const exit = process.exit;
  // Next reports an invalid route by exiting the process; make it a failure.
  process.exit = (() => {
    throw new Error('next.config.mjs redirects failed Next route validation');
  }) as typeof process.exit;
  try {
    const { redirects } = await loadCustomRoutes({ ...nextConfig });
    return redirects.map((r: object) => buildCustomRoute('redirect', r, '', false));
  } finally {
    process.exit = exit;
    delete process.env.VERCEL_ENV;
  }
}

/** What Next answers for a request, the way its router walks the redirect list. */
function resolve(routes: Route[], pathname: string, host = SITE_HOST) {
  for (const route of routes) {
    const params = route.match(pathname);
    if (!params) continue;
    const hostParams = matchHas({ headers: { host } }, {}, route.has, route.missing);
    if (!hostParams) continue;
    const { parsedDestination } = prepareDestination({
      appendParamsToQuery: false,
      destination: route.destination,
      params: { ...params, ...hostParams },
      query: {},
    });
    return {
      status: route.permanent ? 308 : 307,
      location: formatUrl(parsedDestination),
    };
  }
  return null;
}

/** The path a browser puts on the wire for a slug (’ percent-encoded, ( ) raw). */
const wirePath = (prefix: string, slug: string) =>
  new URL(`${prefix}/${slug}`, SITE_URL).pathname;

test('a renamed legacy post 308s to the slug it was migrated under', async () => {
  const routes = await loadRedirects();
  assert.deepEqual(resolve(routes, '/blog/indian-food-chai-soft-power'), {
    status: 308,
    location: '/blog/indian-food-chai-and-soft-power',
  });
});

test('every legacy post without a live post redirects; renames point at a live post', async () => {
  const routes = await loadRedirects();
  assert.ok(
    legacySlugs.some((s) => s.includes('’')),
    'fixture: a slug with ’ exists'
  );
  assert.ok(
    legacySlugs.some((s) => s.includes('(')),
    'fixture: a slug with ( exists'
  );
  for (const slug of legacySlugs.filter((s) => !postSlugs.has(s))) {
    const res = resolve(routes, wirePath('/blog', slug));
    assert.ok(res, `/blog/${slug} has no redirect`);
    if (res.status === 308) {
      const target = res.location.replace(/^\/blog\//, '');
      assert.ok(postSlugs.has(target), `/blog/${slug} renames to missing post ${target}`);
      continue;
    }
    assert.equal(res.status, 307, `/blog/${slug}`);
    const url = new URL(res.location);
    assert.equal(url.origin, LEGACY_URL, `/blog/${slug}`);
    assert.equal(decodeURIComponent(url.pathname), `/blog/${slug}`);
  }
});

test('a slug with ’ also redirects when the router sees the decoded path', async () => {
  const routes = await loadRedirects();
  for (const slug of legacySlugs.filter((s) => s.includes('’'))) {
    assert.equal(resolve(routes, `/blog/${slug}`)?.status, 307, slug);
  }
});

test('poetry, index and poems, 307s to the archive', async () => {
  const routes = await loadRedirects();
  assert.deepEqual(resolve(routes, '/poetry'), {
    status: 307,
    location: `${LEGACY_URL}/poetry`,
  });
  assert.deepEqual(resolve(routes, '/poetry/the-mask'), {
    status: 307,
    location: `${LEGACY_URL}/poetry/the-mask`,
  });
});

test('no redirect shadows a live post or daily entry', async () => {
  const routes = await loadRedirects();
  for (const slug of postSlugs) {
    assert.equal(resolve(routes, wirePath('/blog', slug)), null, `/blog/${slug}`);
  }
  for (const slug of slugs('content/daily', '.mdoc')) {
    assert.equal(resolve(routes, wirePath('/daily', slug)), null, `/daily/${slug}`);
  }
});

test('production 308s any other host to the canonical host, path kept', async () => {
  const routes = await loadRedirects('production');
  assert.deepEqual(resolve(routes, '/blog/x', 'site-abc123.vercel.app'), {
    status: 308,
    location: `${SITE_URL}/blog/x`,
  });
  assert.deepEqual(resolve(routes, '/', 'site-abc123.vercel.app'), {
    status: 308,
    location: SITE_URL,
  });
  assert.equal(resolve(routes, '/blog/x', SITE_HOST), null);
  assert.equal(resolve(routes, '/blog/x', `${SITE_HOST}:443`), null);
});

test('preview and local builds serve every host', async () => {
  for (const env of ['preview', undefined]) {
    const routes = await loadRedirects(env);
    assert.equal(resolve(routes, '/blog/x', 'site-abc123.vercel.app'), null, String(env));
  }
});
