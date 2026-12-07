#!/usr/bin/env node
/**
 * legacy-verify.mjs
 *
 * Acceptance test for the deployed archive. The archive is static HTML and
 * CSS (scripts/legacy-static.mjs baked out the Framer runtime and the forms),
 * and tests/legacy-archive.test.ts already holds legacy/site on disk to its
 * content and to "no script, no form, nothing from another origin". So this
 * checks only what the deploy can break, against the live origin:
 *
 *   pages    every route answers 200 with exactly the bytes on disk, the
 *            noindex header, and a CSP that forbids script
 *   assets   every image, font and audio file a page loads from this origin
 *            answers 200, so none was left out of the upload
 *   robots   robots.txt lets crawlers reach the noindex; an unknown route 404s
 *
 * Usage:
 *   node scripts/legacy-verify.mjs
 *
 * Env: LEGACY_ORIGIN overrides the origin under test (a preview deployment).
 */

import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { site } from '../site.config.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SITE_DIR = join(ROOT, 'legacy/site');
const ORIGIN = (process.env.LEGACY_ORIGIN ?? site.legacyUrl).replace(/\/$/, '');
const CONCURRENCY = 8;
const CF_CHALLENGE =
  /<script>\(function\(\)\{function c\(\)\{[\s\S]*?__CF\$cv\$params[\s\S]*?<\/script>/;

let failures = 0;
const fail = (what, detail) => {
  failures++;
  console.error(`  FAIL ${what}: ${detail}`);
};
const ok = (what) => console.log(`  ok   ${what}`);

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

/** legacy/site/blog/x.html → { route: '/blog/x', file }, index.html → '/'. */
function pages() {
  return walk(SITE_DIR)
    .filter((f) => f.endsWith('.html') && !f.endsWith('404.html'))
    .map((file) => {
      const route = '/' + file.slice(SITE_DIR.length + 1).replace(/\.html$/, '');
      return { route: route === '/index' ? '/' : route, file };
    })
    .sort((a, b) => a.route.localeCompare(b.route));
}

async function mapLimit(items, fn) {
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
      while (cursor < items.length) await fn(items[cursor++]);
    })
  );
}

// --- pages -------------------------------------------------------------------

async function checkPages(list) {
  console.log(`\npages (${list.length})`);
  let bad = 0;
  await mapLimit(list, async ({ route, file }) => {
    let res, body;
    try {
      res = await fetch(ORIGIN + route);
      body = Buffer.from(await res.arrayBuffer());
    } catch (err) {
      bad++;
      return fail(route, err.message);
    }
    if (res.status !== 200) return (bad++, fail(route, `status ${res.status}`));
    // A stale deploy serves the previous bake; the content test only saw disk.
    // Cloudflare's bot detection appends one inline challenge <script> at the
    // edge (blocked by the page CSP); it is not part of the bake.
    const served = body.toString('utf8').replace(CF_CHALLENGE, '');
    if (served !== readFileSync(file, 'utf8')) {
      return (bad++, fail(route, 'served bytes differ from legacy/site'));
    }
    if (!(res.headers.get('x-robots-tag') ?? '').includes('noindex')) {
      return (bad++, fail(route, 'no x-robots-tag noindex header'));
    }
    if (
      !(res.headers.get('content-security-policy') ?? '').includes("script-src 'none'")
    ) {
      return (bad++, fail(route, "CSP does not carry script-src 'none'"));
    }
  });
  if (bad === 0) ok(`${list.length} routes: 200, as on disk, noindex, no script allowed`);
}

/**
 * Same-origin subresource paths the pages load: src, srcset, url() and icon
 * links, absolute (the archive's own origin) or root-relative. `content`
 * attributes are skipped: those are metadata, never fetched. The query
 * (Framer's `?scale-down-to=` and the like) is dropped; the Worker ignores it
 * when it picks the object.
 */
function assetPaths(list) {
  const paths = new Set();
  for (const { file } of list) {
    const html = readFileSync(file, 'utf8').replace(/\scontent="[^"]*"/g, '');
    for (const [, path] of html.matchAll(/(\/(?:fr-mirr|audio)\/[^\s"'),?&]+)/g)) {
      paths.add(path);
    }
  }
  return [...paths].sort();
}

async function checkAssets(list) {
  const paths = assetPaths(list);
  console.log(`\nassets (${paths.length})`);
  let bad = 0;
  await mapLimit(paths, async (path) => {
    try {
      const res = await fetch(ORIGIN + path, { method: 'HEAD' });
      if (res.status !== 200) {
        bad++;
        fail(path, `status ${res.status}`);
      }
    } catch (err) {
      bad++;
      fail(path, err.message);
    }
  });
  if (bad === 0) ok(`${paths.length} same-origin assets answer 200`);
}

// --- robots and 404 ----------------------------------------------------------

async function checkRobotsAnd404() {
  console.log('\nrobots + 404');
  const robots = await fetch(`${ORIGIN}/robots.txt`);
  const body = await robots.text();
  // Crawlers must reach the pages to see their noindex; a blanket Disallow
  // leaves the URLs indexable from the main site's links.
  if (robots.status !== 200 || /^\s*Disallow:\s*\/\s*$/m.test(body)) {
    fail(
      'robots.txt',
      `status ${robots.status}, body ${JSON.stringify(body.slice(0, 80))}`
    );
  } else {
    ok('robots.txt lets crawlers reach the noindex');
  }

  const missing = await fetch(`${ORIGIN}/this-route-does-not-exist`);
  if (missing.status !== 404) fail('unknown route', `status ${missing.status}, want 404`);
  else ok('unknown route serves the archive 404');
}

// --- run ---------------------------------------------------------------------

const list = pages();
console.log(`legacy-verify: ${ORIGIN}`);
await checkPages(list);
await checkAssets(list);
await checkRobotsAnd404();

console.log(
  failures === 0
    ? '\nlegacy-verify: all checks passed'
    : `\nlegacy-verify: ${failures} failed`
);
process.exit(failures === 0 ? 0 : 1);
