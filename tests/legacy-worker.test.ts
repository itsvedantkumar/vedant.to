// Covers legacy/worker/index.mjs (the archive at the legacy host) with fake
// bindings: an in-memory MIRROR bucket that counts reads, a Map-backed
// caches.default, and an ASSETS binding that serves the tracked legacy/site
// tree from disk.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import worker from '../legacy/worker/index.mjs';

const SITE = join(import.meta.dirname, '..', 'legacy', 'site');
const ORIGIN = 'https://archive.test';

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
let buffered = 0;

const env = {
  MIRROR_VERSION: 'v1',
  MIRROR: {
    async get(key: string) {
      gets++;
      if (key !== 'fr-mirr/a.js') return null;
      return {
        size: BYTES.length,
        get body() {
          return new Blob([BYTES]).stream();
        },
        async arrayBuffer() {
          buffered++;
          return BYTES.slice().buffer;
        },
      };
    },
  },
  ASSETS: {
    async fetch(req: Request) {
      const path = new URL(req.url).pathname;
      try {
        return new Response(await readFile(join(SITE, path)), { status: 200 });
      } catch {
        return new Response('not found', { status: 404 });
      }
    },
  },
};

async function get(url: string) {
  const pending: Promise<unknown>[] = [];
  const res = await worker.fetch(new Request(url), env, {
    waitUntil: (p: Promise<unknown>) => pending.push(p),
  });
  await Promise.all(pending);
  return res;
}

beforeEach(() => {
  cacheStore.clear();
  gets = 0;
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

test('a miss without a range streams the object instead of buffering it', async () => {
  const res = await get(`${ORIGIN}/fr-mirr/a.js`);
  assert.equal(await res.text(), 'abcdef');
  assert.equal(res.headers.get('content-length'), '6');
  assert.equal(buffered, 0);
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
