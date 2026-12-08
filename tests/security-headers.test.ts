// Covers the static headers in next.config.mjs as Next itself loads and
// matches them: the CMS gets the same Permissions-Policy as the public site.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import nextConfig from '../next.config.mjs';

const require = createRequire(import.meta.url);
const { default: loadCustomRoutes } = require('next/dist/lib/load-custom-routes.js');
const { buildCustomRoute } = require('next/dist/server/lib/router-utils/filesystem.js');

type HeaderRoute = {
  headers: { key: string; value: string }[];
  match: (pathname: string) => false | Record<string, string>;
};

/** The headers Next sets on a response for `pathname`; later routes win. */
async function headersFor(pathname: string): Promise<Map<string, string>> {
  const { headers } = await loadCustomRoutes({ ...nextConfig });
  const routes: HeaderRoute[] = headers.map((r: object) =>
    buildCustomRoute('header', r, '', false)
  );
  const out = new Map<string, string>();
  for (const route of routes) {
    if (!route.match(pathname)) continue;
    for (const { key, value } of route.headers) out.set(key.toLowerCase(), value);
  }
  return out;
}

test('the CMS carries the same Permissions-Policy as the public site', async () => {
  const policy = (await headersFor('/')).get('permissions-policy');
  assert.ok(policy?.includes('camera=()'));
  for (const path of ['/keystatic', '/keystatic/branch/main']) {
    assert.equal((await headersFor(path)).get('permissions-policy'), policy, path);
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
