// Covers components/diary/sealed.ts's read links: the page asks the server
// for links to read sealed files straight from storage, batched per tick and
// cached until shortly before they expire, and falls back to the file's own
// route when storage refuses or cannot be reached. `fetch` is a stand-in for
// the links route, storage and the media routes (tests/diary-routes.test.ts
// proves the routes); the sealing is the real lib/diary/crypto.mjs.
import { beforeEach, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  importDataKey,
  newDataKeyBytes,
  photoAad,
  sealBytes,
  videoAad,
} from '@/lib/diary/crypto.mjs';
import {
  fileLink,
  forgetLinks,
  readSealedBytes,
  readVideoPart,
  warmLinks,
} from '@/components/diary/sealed';

const key = await importDataKey(newDataKeyBytes());
const STORAGE = 'https://storage.test';
const TTL = 300;
const linkOf = (id: string) =>
  `${STORAGE}/bucket/diary/photos/${id}?X-Amz-Signature=${id}`;
const ids = (n: number, from = 0) =>
  Array.from({ length: n }, (_, i) => `id${String(from + i).padStart(13, '0')}`);

type Answer = Response | 'throw';

/**
 * A stand-in for the network. The links route answers a link for every id
 * asked (or `links(ids)`), storage and the media routes answer the sealed
 * bytes (or `storage(url)`, `route(path)`); `asked` lists every request.
 */
function network(
  t: TestContext,
  o: {
    links?: (ids: string[]) => Answer | undefined;
    storage?: (url: string) => Answer;
    route?: (path: string) => Answer;
    sealed?: Uint8Array<ArrayBuffer>;
  } = {}
) {
  const asked: string[] = [];
  const answer = (a: Answer) => {
    if (a === 'throw') throw new TypeError('Failed to fetch');
    return a;
  };
  t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
    asked.push(input);
    init?.signal?.throwIfAborted();
    if (input.startsWith('/api/diary/files?ids=')) {
      const wanted = input.slice('/api/diary/files?ids='.length).split(',');
      return answer(
        o.links?.(wanted) ??
          Response.json({
            links: Object.fromEntries(wanted.map((id) => [id, linkOf(id)])),
            ttl: TTL,
          })
      );
    }
    if (input.startsWith(STORAGE))
      return answer(o.storage?.(input) ?? new Response(o.sealed ?? null));
    return answer(o.route?.(input) ?? new Response(o.sealed ?? null));
  });
  return {
    asked,
    linkAsks: () => asked.filter((a) => a.startsWith('/api/diary/files?')),
  };
}

/** A photo's id, plain bytes and sealed bytes. */
async function photo() {
  const id = 'PPPPPPPPPPPPPPPP';
  const plain = new Uint8Array(randomBytes(64));
  return { id, plain, sealed: await sealBytes(key, plain, photoAad(id)) };
}

beforeEach(() => forgetLinks());

test('ids asked in one tick go out as one request, and each hears its own link', async (t) => {
  const [a, b, c] = ids(3);
  const net = network(t, {
    links: (wanted) =>
      Response.json({
        links: Object.fromEntries(
          wanted.filter((id) => id !== c).map((id) => [id, linkOf(id)])
        ),
        ttl: TTL,
      }),
  });
  const got = await Promise.all([fileLink(a), fileLink(b), fileLink(c), fileLink(a)]);
  assert.deepEqual(got, [linkOf(a), linkOf(b), null, linkOf(a)]);
  assert.deepEqual(net.asked, [`/api/diary/files?ids=${a},${b},${c}`]);
});

test('more than 100 ids go out in groups of 100', async (t) => {
  const many = ids(150);
  const net = network(t);
  const got = await Promise.all(many.map((id) => fileLink(id)));
  assert.deepEqual(got, many.map(linkOf));
  assert.deepEqual(net.asked, [
    `/api/diary/files?ids=${many.slice(0, 100).join(',')}`,
    `/api/diary/files?ids=${many.slice(100).join(',')}`,
  ]);
});

test('a cached link is reused until 30 s before it expires, then asked for again', async (t) => {
  const [a] = ids(1);
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const net = network(t);
  assert.equal(await fileLink(a), linkOf(a));
  now += (TTL - 30) * 1000 - 1;
  assert.equal(await fileLink(a), linkOf(a));
  assert.equal(net.linkAsks().length, 1);
  now += 1;
  assert.equal(await fileLink(a), linkOf(a));
  assert.equal(net.linkAsks().length, 2);
});

test('warmLinks asks ahead, so the read that follows goes straight to storage', async (t) => {
  const p = await photo();
  const net = network(t, { sealed: p.sealed });
  warmLinks([p.id]);
  // The same request warmLinks started, not a second one.
  assert.equal(await fileLink(p.id), linkOf(p.id));
  assert.deepEqual(await readSealedBytes(key, 'photos', p.id, photoAad(p.id)), p.plain);
  assert.deepEqual(net.asked, [`/api/diary/files?ids=${p.id}`, linkOf(p.id)]);
});

test('a 401 from the links route answers ended to every waiter, and nothing is read', async (t) => {
  const [a, b] = ids(2);
  const net = network(t, {
    links: () => Response.json({ error: 'unauthorized' }, { status: 401 }),
  });
  assert.deepEqual(await Promise.all([fileLink(a), fileLink(b)]), ['ended', 'ended']);
  assert.equal(await readSealedBytes(key, 'audio', a, 'x'), 'ended');
  assert.equal(net.asked.filter((x) => !x.startsWith('/api/diary/files?')).length, 0);
});

test('without links (the route failing) a file is read from its route', async (t) => {
  const p = await photo();
  const net = network(t, {
    sealed: p.sealed,
    links: () => Response.json({ error: 'files unavailable' }, { status: 503 }),
  });
  assert.deepEqual(await readSealedBytes(key, 'photos', p.id, photoAad(p.id)), p.plain);
  assert.deepEqual(net.asked, [
    `/api/diary/files?ids=${p.id}`,
    `/api/diary/photos/${p.id}`,
  ]);
});

for (const [what, refusal] of [
  ['storage refusing the link (403)', () => new Response('<Error/>', { status: 403 })],
  ['storage out of reach', () => 'throw' as const],
] as const)
  test(`${what}: the file is read from its route, and links rest for 60 s`, async (t) => {
    const p = await photo();
    let now = 1_000_000;
    t.mock.method(Date, 'now', () => now);
    let refusing = true;
    const net = network(t, {
      sealed: p.sealed,
      storage: () => (refusing ? refusal() : new Response(p.sealed)),
    });
    assert.deepEqual(await readSealedBytes(key, 'photos', p.id, photoAad(p.id)), p.plain);
    assert.deepEqual(net.asked, [
      `/api/diary/files?ids=${p.id}`,
      linkOf(p.id),
      `/api/diary/photos/${p.id}`,
    ]);
    // Within 60 s the next read goes straight to its route, asking for no link.
    refusing = false;
    now += 60_000 - 1;
    assert.deepEqual(await readSealedBytes(key, 'photos', p.id, photoAad(p.id)), p.plain);
    assert.equal(net.linkAsks().length, 1);
    assert.equal(net.asked.at(-1), `/api/diary/photos/${p.id}`);
    // After it, the link was forgotten: the next read asks for a fresh one.
    now += 1;
    assert.deepEqual(await readSealedBytes(key, 'photos', p.id, photoAad(p.id)), p.plain);
    assert.equal(net.linkAsks().length, 2);
    assert.equal(net.asked.at(-1), linkOf(p.id));
  });

for (const [what, failure] of [
  ['answering 503', () => Response.json({ error: 'files unavailable' }, { status: 503 })],
  ['out of reach', () => 'throw' as const],
] as const)
  test(`the links route ${what}: no links are asked for 60 s, reads use the routes`, async (t) => {
    const parts = ids(3);
    const plain = new Uint8Array(randomBytes(64));
    const sealedFor = new Map<string, Uint8Array<ArrayBuffer>>();
    for (const id of parts) sealedFor.set(id, await sealBytes(key, plain, videoAad(id)));
    let now = 1_000_000;
    t.mock.method(Date, 'now', () => now);
    let failing = true;
    const net = network(t, {
      links: () => (failing ? failure() : undefined),
      route: (path) => new Response(sealedFor.get(path.split('/').at(-1)!)),
      storage: (url) => new Response(sealedFor.get(parts.find((p) => url.includes(p))!)),
    });
    assert.deepEqual(await readVideoPart(key, parts, 0), plain);
    failing = false;
    now += 60_000 - 1;
    assert.deepEqual(await readVideoPart(key, parts, 1), plain);
    assert.deepEqual(
      await readSealedBytes(key, 'video', parts[2], videoAad(parts[2])),
      plain
    );
    assert.deepEqual(net.linkAsks(), [`/api/diary/files?ids=${parts.join(',')}`]);
    assert.deepEqual(net.asked.slice(1), [
      `/api/diary/video/${parts[0]}`,
      `/api/diary/video/${parts[1]}`,
      `/api/diary/video/${parts[2]}`,
    ]);
    now += 1;
    assert.deepEqual(await readVideoPart(key, parts, 1), plain);
    assert.equal(net.linkAsks().length, 2);
    assert.equal(net.asked.at(-1), linkOf(parts[1]));
  });

test('forgetLinks ends the rest after a links failure', async (t) => {
  const [a] = ids(1);
  let failing = true;
  const net = network(t, {
    links: () => (failing ? Response.json({ error: 'x' }, { status: 503 }) : undefined),
  });
  assert.equal(await fileLink(a), null);
  failing = false;
  assert.equal(await fileLink(a), null);
  assert.equal(net.linkAsks().length, 1);
  forgetLinks();
  assert.equal(await fileLink(a), linkOf(a));
  assert.equal(net.linkAsks().length, 2);
});

test('a read aborted while storage answers fails with the abort and does not fall back', async (t) => {
  const p = await photo();
  const stop = new AbortController();
  const net = network(t, {
    storage: () => {
      stop.abort();
      throw stop.signal.reason;
    },
  });
  await assert.rejects(
    readSealedBytes(key, 'photos', p.id, photoAad(p.id), stop.signal),
    { name: 'AbortError' }
  );
  assert.deepEqual(net.asked, [`/api/diary/files?ids=${p.id}`, linkOf(p.id)]);
});

test('a read aborted while its link is asked for reads nothing', async (t) => {
  const p = await photo();
  const stop = new AbortController();
  const net = network(t, {
    links: (wanted) => {
      stop.abort();
      return Response.json({ links: { [wanted[0]]: linkOf(wanted[0]) }, ttl: TTL });
    },
  });
  await assert.rejects(
    readSealedBytes(key, 'photos', p.id, photoAad(p.id), stop.signal),
    { name: 'AbortError' }
  );
  assert.deepEqual(net.asked, [`/api/diary/files?ids=${p.id}`]);
});

test('bytes from storage that do not open under the label fail without a second read', async (t) => {
  const p = await photo();
  const net = network(t, { sealed: p.sealed });
  await assert.rejects(readSealedBytes(key, 'audio', p.id, 'another label'));
  assert.deepEqual(net.asked, [`/api/diary/files?ids=${p.id}`, linkOf(p.id)]);
});

test('forgetLinks empties the cache: the next read asks for its link again', async (t) => {
  const [a] = ids(1);
  const net = network(t);
  assert.equal(await fileLink(a), linkOf(a));
  forgetLinks();
  assert.equal(await fileLink(a), linkOf(a));
  assert.equal(net.linkAsks().length, 2);
});

test('a links answer that arrives after forgetLinks is not cached', async (t) => {
  const [a] = ids(1);
  const net = network(t, {
    links: (wanted) => {
      forgetLinks();
      return Response.json({ links: { [wanted[0]]: linkOf(wanted[0]) }, ttl: TTL });
    },
  });
  assert.equal(await fileLink(a), linkOf(a));
  assert.equal(await fileLink(a), linkOf(a));
  assert.equal(net.linkAsks().length, 2);
});

test('a video part read without a live link asks for every part’s link in one request', async (t) => {
  const parts = ids(6);
  const plain = new Uint8Array(randomBytes(64));
  let now = 1_000_000;
  t.mock.method(Date, 'now', () => now);
  const net = network(t, {
    storage: (url) => {
      const id = parts.find((p) => url.includes(`/${p}?`))!;
      return new Response(sealedFor.get(id));
    },
  });
  const sealedFor = new Map<string, Uint8Array<ArrayBuffer>>();
  for (const id of parts) sealedFor.set(id, await sealBytes(key, plain, videoAad(id)));
  // The tile came near: its links were asked for, and they ran out before the tap.
  warmLinks(parts);
  assert.equal(await fileLink(parts[0]), linkOf(parts[0]));
  now += (TTL - 30) * 1000;
  for (const i of [0, 1, 2, 5])
    assert.deepEqual(await readVideoPart(key, parts, i), plain);
  assert.deepEqual(net.linkAsks(), [
    `/api/diary/files?ids=${parts.join(',')}`,
    `/api/diary/files?ids=${parts.join(',')}`,
  ]);
});
