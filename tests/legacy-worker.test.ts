// Covers legacy/worker/index.mjs (the archive at the legacy host) with fake
// bindings: an in-memory MIRROR bucket that counts reads, a Map-backed
// caches.default, and an ASSETS binding that serves the tracked legacy/site
// tree from disk.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import worker from '../legacy/worker/index.mjs';

const SITE = join(import.meta.dirname, '..', 'legacy', 'site');
const ORIGIN = 'https://archive.test';
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.mp3': 'audio/mpeg',
};

const cacheStore = new Map<string, Response>();
Object.assign(globalThis, {
  caches: {
    default: {
      async match(req: Request) {
        return cacheStore.get(req.url)?.clone();
      },
      async put(req: Request, res: Response) {
        cacheStore.set(req.url, res);
      },
    },
  },
});

const BYTES = new TextEncoder().encode('abcdef');
let gets = 0;
let heads = 0;
/** The bytes read from the bucket into memory. */
let buffered = 0;

const env = {
  MIRROR_VERSION: 'v1',
  MIRROR: {
    async head(key: string) {
      heads++;
      return key === 'fr-mirr/a.js' ? { size: BYTES.length } : null;
    },
    async get(key: string, opts?: { range?: { offset: number; length: number } }) {
      gets++;
      if (key !== 'fr-mirr/a.js') return null;
      const { offset, length } = opts?.range ?? { offset: 0, length: BYTES.length };
      return {
        size: BYTES.length,
        get body() {
          return new Blob([BYTES]).stream();
        },
        async arrayBuffer() {
          buffered += length;
          return BYTES.slice(offset, offset + length).buffer;
        },
      };
    },
  },
  // What the static-assets binding does with `html_handling: 'auto-trailing-slash'`
  // and `not_found_handling: '404-page'`: `/x` serves x.html, `/` index.html, a
  // miss 404.html, each typed by its extension.
  ASSETS: {
    async fetch(req: Request) {
      const path = new URL(req.url).pathname;
      const file = path === '/' ? 'index.html' : extname(path) ? path : `${path}.html`;
      try {
        return new Response(await readFile(join(SITE, file)), {
          status: 200,
          headers: { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' },
        });
      } catch {
        return new Response(await readFile(join(SITE, '404.html')), {
          status: 404,
          headers: { 'content-type': TYPES['.html'] },
        });
      }
    },
  },
};

async function get(url: string, init?: RequestInit) {
  const pending: Promise<unknown>[] = [];
  const res = await worker.fetch(new Request(url, init), env, {
    waitUntil: (p: Promise<unknown>) => pending.push(p),
  });
  await Promise.all(pending);
  return res;
}

beforeEach(() => {
  cacheStore.clear();
  gets = 0;
  heads = 0;
  buffered = 0;
});

test('plain http is redirected to https with the same host, path and query', async () => {
  const res = await get('http://archive.test/blog/x?q=1');
  assert.equal(res.status, 301);
  assert.equal(res.headers.get('location'), 'https://archive.test/blog/x?q=1');
});

test('junk query strings share one cache entry', async () => {
  assert.equal(await (await get(`${ORIGIN}/fr-mirr/a.js?x=1`)).text(), 'abcdef');
  assert.equal(await (await get(`${ORIGIN}/fr-mirr/a.js?x=2`)).text(), 'abcdef');
  assert.equal(gets, 1);
});

test('different ranges are cached separately and sliced exactly', async () => {
  assert.equal(await (await get(`${ORIGIN}/fr-mirr/a.js?range=0-1,4-5`)).text(), 'abef');
  assert.equal(await (await get(`${ORIGIN}/fr-mirr/a.js?range=2-3`)).text(), 'cd');
  assert.equal(gets, 2);
});

test('a malformed range is refused without an R2 read', async () => {
  const res = await get(`${ORIGIN}/fr-mirr/a.js?range=junk`);
  assert.equal(res.status, 400);
  assert.equal(gets, 0);
});

test('one range written two ways is one cache entry', async () => {
  for (const range of ['0-1,4-5', '00-1,004-05']) {
    const res = await get(`${ORIGIN}/fr-mirr/a.js?range=${range}`);
    assert.equal(await res.text(), 'abef');
  }
  assert.equal(gets, 1);
});

test('a range reads only the bytes from its first to its last', async () => {
  const res = await get(`${ORIGIN}/fr-mirr/a.js?range=3-3,1-1`);
  assert.equal(await res.text(), 'db');
  assert.equal(res.headers.get('content-length'), '2');
  assert.equal(buffered, 3);
});

test('a range that is backwards, past the end or longer than the file reads nothing', async () => {
  for (const range of ['3-2', '4-6', '9-9', '0-5,0-5', `0-${'9'.repeat(30)}`]) {
    const res = await get(`${ORIGIN}/fr-mirr/a.js?range=${range}`);
    assert.equal(res.status, 400, range);
  }
  assert.equal(gets, 0);
});

test('HEAD answers as GET does, without reading the file', async () => {
  for (const query of ['', '?range=0-1']) {
    const head = await get(`${ORIGIN}/fr-mirr/a.js${query}`, { method: 'HEAD' });
    assert.equal(gets, 0);
    const full = await get(`${ORIGIN}/fr-mirr/a.js${query}`);
    assert.equal(await head.text(), '');
    assert.equal(head.status, 200);
    assert.deepEqual([...head.headers], [...full.headers]);
    cacheStore.clear();
    gets = 0;
  }
  const missing = await get(`${ORIGIN}/fr-mirr/none.js`, { method: 'HEAD' });
  assert.equal(missing.status, 404);
  assert.equal(gets, 0);
});

test('a miss without a range streams the object instead of buffering it', async () => {
  const res = await get(`${ORIGIN}/fr-mirr/a.js`);
  assert.equal(await res.text(), 'abcdef');
  assert.equal(res.headers.get('content-length'), '6');
  assert.equal(buffered, 0);
  assert.equal(heads, 0);
});

test('mirrored runtime assets are served immutable for a year', async () => {
  const res = await get(`${ORIGIN}/fr-mirr/a.js`);
  assert.equal(res.headers.get('cache-control'), 'public, max-age=31536000, immutable');
});

test('the archive robots.txt lets crawlers reach the noindex', async () => {
  const res = await get(`${ORIGIN}/robots.txt`);
  assert.equal(res.status, 200);
  assert.doesNotMatch(await res.text(), /^\s*Disallow:\s*\/\s*$/m);
});

test('every archive response carries the security headers', async () => {
  const cases: [string, RequestInit?][] = [
    [`${ORIGIN}/robots.txt`],
    [`${ORIGIN}/no-such-page`],
    [`${ORIGIN}/fr-mirr/a.js`],
    // The same object again is a cache hit, which must carry them too.
    [`${ORIGIN}/fr-mirr/a.js`],
    [`${ORIGIN}/fr-mirr/a.js?range=junk`],
    [`${ORIGIN}/fr-mirr/missing.js`],
    ['http://archive.test/blog/x'],
    [`${ORIGIN}/`, { method: 'POST' }],
  ];
  for (const [url, init] of cases) {
    const { headers } = await get(url, init);
    const label = `${init?.method ?? 'GET'} ${url}`;
    assert.equal(
      headers.get('strict-transport-security'),
      'max-age=63072000; includeSubDomains',
      label
    );
    assert.equal(headers.get('x-frame-options'), 'DENY', label);
    assert.equal(headers.get('x-content-type-options'), 'nosniff', label);
    assert.equal(
      headers.get('referrer-policy'),
      'strict-origin-when-cross-origin',
      label
    );
    assert.equal(headers.get('cross-origin-opener-policy'), 'same-origin', label);
    assert.equal(
      headers.get('permissions-policy'),
      'camera=(), microphone=(), geolocation=()',
      label
    );
    assert.match(
      headers.get('content-security-policy') ?? '',
      /frame-ancestors 'none'/,
      label
    );
  }
});

const PAGE_CSP =
  "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; " +
  "font-src 'self'; media-src 'self'; frame-src https://www.youtube.com https://open.spotify.com; " +
  "form-action 'none'; base-uri 'none'; frame-ancestors 'none'";

test('archive pages, the 404 page included, get the locked-down page CSP', async () => {
  for (const url of [
    `${ORIGIN}/`,
    `${ORIGIN}/blog/americophile`,
    `${ORIGIN}/no-such-page`,
  ]) {
    const res = await get(url);
    assert.match(res.headers.get('content-type') ?? '', /^text\/html/, url);
    assert.equal(res.headers.get('content-security-policy'), PAGE_CSP, url);
  }
});

test('non-HTML responses keep the framing-only CSP', async () => {
  for (const url of [
    `${ORIGIN}/robots.txt`,
    `${ORIGIN}/fr-mirr/a.js`,
    `${ORIGIN}/fr-mirr/a.js?range=junk`,
    'http://archive.test/blog/x',
  ]) {
    const res = await get(url);
    assert.equal(
      res.headers.get('content-security-policy'),
      "frame-ancestors 'none'",
      url
    );
  }
});
