// Covers the redirects in next.config.mjs as Next itself loads, validates and
// matches them: every URL of the archived Framer blog either still reaches its
// post or lands on the archive, no redirect hides a live page, and production
// answers on one host only. The tree checks run against the real content/ and
// legacy/ trees, so migrating a post or adding one keeps being checked, and
// against a fixture tree the CMS could produce (a post migrated under a slug
// with ’, every daily entry deleted). Fixture slug lists cover renames.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import nextConfig from '../next.config.mjs';
import {
  contentRedirects,
  contentRedirectsIn,
  LEGACY_RENAMES,
  slugsIn,
} from '../lib/legacy-redirects.mjs';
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

/** The legacy, post and daily slugs of the tree under `root`. */
function treeSlugs(root: URL) {
  return {
    legacy: slugsIn(new URL('legacy/site/blog/', root), '.html'),
    posts: new Set(slugsIn(new URL('content/posts/', root), '.mdoc')),
    daily: new Set(slugsIn(new URL('content/daily/', root), '.mdoc')),
  };
}

const repo = treeSlugs(new URL('../', import.meta.url));

// The archived blog's slugs, one post migrated under a slug with ’ plus the
// first rename target, and no content/daily/ (git drops an empty directory
// once the CMS deletes the last daily entry).
const fixtureRoot = pathToFileURL(mkdtempSync(join(tmpdir(), 'redirects-tree-')) + '/');
after(() => rmSync(fixtureRoot, { recursive: true, force: true }));
const apostropheSlug = repo.legacy.find((s) => s.includes('’'));
assert.ok(apostropheSlug, 'fixture: a legacy slug with ’ exists');
mkdirSync(new URL('legacy/site/blog/', fixtureRoot), { recursive: true });
mkdirSync(new URL('content/posts/', fixtureRoot), { recursive: true });
for (const slug of repo.legacy) {
  writeFileSync(join(fileURLToPath(fixtureRoot), 'legacy/site/blog', `${slug}.html`), '');
}
for (const slug of [apostropheSlug, Object.values(LEGACY_RENAMES.blog)[0]]) {
  writeFileSync(join(fileURLToPath(fixtureRoot), 'content/posts', `${slug}.mdoc`), '');
}

const trees = [
  { name: 'repo', root: new URL('../', import.meta.url), config: nextConfig },
  {
    name: 'fixture: ’ post live, no content/daily/',
    root: fixtureRoot,
    config: {
      ...nextConfig,
      redirects: async () => contentRedirectsIn(fixtureRoot, LEGACY_URL),
    },
  },
];

async function loadRedirects(vercelEnv?: string, config = nextConfig): Promise<Route[]> {
  if (vercelEnv) process.env.VERCEL_ENV = vercelEnv;
  else delete process.env.VERCEL_ENV;
  const exit = process.exit;
  // Next reports an invalid route by exiting the process; make it a failure.
  process.exit = (() => {
    throw new Error('next.config.mjs redirects failed Next route validation');
  }) as typeof process.exit;
  try {
    const { redirects } = await loadCustomRoutes({ ...config });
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

for (const tree of trees) {
  test(`a rename whose target is live and source is not 308s to the target (${tree.name})`, async () => {
    const routes = await loadRedirects(undefined, tree.config);
    const { posts, daily } = treeSlugs(tree.root);
    const live = { blog: posts, daily };
    for (const section of ['blog', 'daily'] as const) {
      for (const [from, to] of Object.entries(LEGACY_RENAMES[section])) {
        if (!live[section].has(to) || live[section].has(from)) continue;
        assert.deepEqual(resolve(routes, `/${section}/${from}`), {
          status: 308,
          location: `/${section}/${to}`,
        });
      }
    }
  });

  test(`every legacy post without a live post redirects; renames point at a live post (${tree.name})`, async () => {
    const routes = await loadRedirects(undefined, tree.config);
    const { legacy, posts } = treeSlugs(tree.root);
    assert.ok(
      legacy.some((s) => s.includes('(')),
      'fixture: a slug with ( exists'
    );
    for (const slug of legacy.filter((s) => !posts.has(s))) {
      const res = resolve(routes, wirePath('/blog', slug));
      assert.ok(res, `/blog/${slug} has no redirect`);
      if (res.status === 308) {
        const target = res.location.replace(/^\/blog\//, '');
        assert.ok(posts.has(target), `/blog/${slug} renames to missing post ${target}`);
        continue;
      }
      assert.equal(res.status, 307, `/blog/${slug}`);
      const url = new URL(res.location);
      assert.equal(url.origin, LEGACY_URL, `/blog/${slug}`);
      assert.equal(decodeURIComponent(url.pathname), `/blog/${slug}`);
    }
  });

  test(`a slug with ’ also redirects when the router sees the decoded path (${tree.name})`, async () => {
    const routes = await loadRedirects(undefined, tree.config);
    const { legacy, posts } = treeSlugs(tree.root);
    for (const slug of legacy.filter((s) => s.includes('’') && !posts.has(s))) {
      assert.equal(resolve(routes, `/blog/${slug}`)?.status, 307, slug);
    }
  });

  test(`no redirect shadows a live post or daily entry (${tree.name})`, async () => {
    const routes = await loadRedirects(undefined, tree.config);
    const { posts, daily } = treeSlugs(tree.root);
    for (const slug of posts) {
      assert.equal(resolve(routes, wirePath('/blog', slug)), null, `/blog/${slug}`);
    }
    for (const slug of daily) {
      assert.equal(resolve(routes, wirePath('/daily', slug)), null, `/daily/${slug}`);
    }
  });
}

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

// ── content the CMS can change ─────────────────────────────────────────────

type Slugs = { posts?: string[]; daily?: string[]; legacyPosts?: string[] };

/** The redirects Next builds from contentRedirects over fixture slug lists. */
function loadFixture({ posts = [], daily = [], legacyPosts = [] }: Slugs) {
  const list = contentRedirects({
    posts: new Set(posts),
    daily: new Set(daily),
    legacyPosts,
    legacyUrl: LEGACY_URL,
  });
  return loadRedirects(undefined, { ...nextConfig, redirects: async () => list });
}

const [[renamedFrom, renamedTo]] = Object.entries(LEGACY_RENAMES.blog);
const [[dailyFrom, dailyTo]] = Object.entries(LEGACY_RENAMES.daily);

test('a renamed post 308s to its new slug while the new slug is live', async () => {
  const routes = await loadFixture({ posts: [renamedTo], legacyPosts: [renamedFrom] });
  assert.deepEqual(resolve(routes, `/blog/${renamedFrom}`), {
    status: 308,
    location: `/blog/${renamedTo}`,
  });
});

test('a rename whose target is not live answers 307 to the archive', async () => {
  const routes = await loadFixture({ legacyPosts: [renamedFrom] });
  assert.deepEqual(resolve(routes, `/blog/${renamedFrom}`), {
    status: 307,
    location: `${LEGACY_URL}/blog/${renamedFrom}`,
  });
  assert.equal(resolve(routes, `/blog/${renamedTo}`), null);
});

test('a live post whose slug is a rename source has no redirect', async () => {
  const routes = await loadFixture({
    posts: [renamedFrom, renamedTo],
    legacyPosts: [renamedFrom],
  });
  assert.equal(resolve(routes, `/blog/${renamedFrom}`), null);
  assert.equal(resolve(routes, `/blog/${renamedTo}`), null);
});

test('the daily rename exists only while its target is live and its source is not', async () => {
  const targetLive = await loadFixture({ daily: [dailyTo] });
  assert.deepEqual(resolve(targetLive, `/daily/${dailyFrom}`), {
    status: 308,
    location: `/daily/${dailyTo}`,
  });
  const bothLive = await loadFixture({ daily: [dailyFrom, dailyTo] });
  assert.equal(resolve(bothLive, `/daily/${dailyFrom}`), null);
  assert.equal(resolve(await loadFixture({}), `/daily/${dailyFrom}`), null);
});
