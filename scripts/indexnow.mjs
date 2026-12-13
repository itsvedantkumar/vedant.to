#!/usr/bin/env node
// Ping IndexNow with every public URL after a production build.
//
// Runs as npm `postbuild`, so Vercel calls it on each deploy. Anything other
// than a production build (local, preview, CI) exits early: IndexNow only
// wants URLs that are live, and only the production build produces those.
// Set INDEXNOW_FORCE=1 to run by hand.
//
// The key is whichever `public/<32 hex>.txt` file exists, so rotating it is a
// one-file change (see README "Forking" and DEPLOY.md step 2).

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { siteHost } from '../site.config.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Index-only sections: no per-item route, so only the listing page is submitted. */
const STATIC_PATHS = ['/', '/blog', '/daily', '/quotes', '/sidequests'];

/** `dated`: the field without which the site hides an item (lib/posts.ts, lib/daily.ts). */
const COLLECTIONS = [
  { dir: 'content/posts', route: '/blog', dated: 'publishedAt' },
  { dir: 'content/daily', route: '/daily', dated: 'date' },
];

export function findKey(publicDir) {
  const hits = readdirSync(publicDir).filter((f) => /^[0-9a-f]{32}\.txt$/.test(f));
  if (hits.length !== 1)
    throw new Error(
      `expected one IndexNow key file in ${publicDir}, found ${hits.length}`
    );
  return hits[0].slice(0, -4);
}

export function isDraft(source) {
  return /^draft:\s*true\s*$/m.test(source);
}

/** Whether the front matter of `source` gives `field` a date (YYYY-MM-DD, quoted or not). */
export function isDated(source, field) {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(source)?.[1] ?? '';
  return new RegExp(`^${field}:[ \\t]*['"]?\\d{4}-\\d{2}-\\d{2}`, 'm').test(front);
}

export function collectUrls(host, contentRoot = root) {
  const urls = STATIC_PATHS.map((p) => `https://${host}${p}`);
  for (const { dir, route, dated } of COLLECTIONS) {
    const abs = join(contentRoot, dir);
    if (!existsSync(abs)) continue;
    for (const file of readdirSync(abs).sort()) {
      if (!file.endsWith('.mdoc')) continue;
      const source = readFileSync(join(abs, file), 'utf8');
      // The site's rule: live only when dated and not a draft.
      if (isDraft(source) || !isDated(source, dated)) continue;
      urls.push(`https://${host}${route}/${file.slice(0, -5)}`);
    }
  }
  return urls;
}

async function main() {
  if (process.env.VERCEL_ENV !== 'production' && !process.env.INDEXNOW_FORCE) {
    console.log('indexnow: skipped (not a production build)');
    return;
  }
  const key = findKey(join(root, 'public'));
  const urlList = collectUrls(siteHost);
  const res = await fetch('https://api.indexnow.org/indexnow', {
    method: 'POST',
    // A hung endpoint would otherwise hold the build for minutes.
    signal: AbortSignal.timeout(10_000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      host: siteHost,
      key,
      keyLocation: `https://${siteHost}/${key}.txt`,
      urlList,
    }),
  });
  // Never fail the build over a crawler ping: the deploy is already good.
  console.log(`indexnow: ${res.status} for ${urlList.length} urls`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) =>
    console.error(`indexnow: ${err instanceof Error ? err.message : err}`)
  );
}
