// Covers lib/visitor-backup.ts: the page script's copies of the visitor id in
// browser storage, which bring a reader's id back after the cookie is lost.
// Every store is faked here; the real ones are thin wrappers over them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  cacheStore,
  type IdStore,
  localStore,
  resolveVisitorId,
} from '@/lib/visitor-backup';

const OLD = '018c2b3a-0000-7000-8000-000000000001'; // UUIDv7 from late 2023
const NEW = '0193f3a4-5b6c-7d8e-9f01-23456789abcd'; // UUIDv7 from late 2024
const V4 = '6f1c2d3e-4a5b-4c6d-8e7f-0123456789ab';

/** A store holding `value`, recording every write. */
function fakeStore(value: string | null = null) {
  const writes: string[] = [];
  const store: IdStore & { writes: string[]; value: string | null } = {
    writes,
    value,
    read: async () => store.value,
    write: async (id) => {
      writes.push(id);
      store.value = id;
    },
  };
  return store;
}

function cookieJar() {
  const set: string[] = [];
  return { set, setCookie: (id: string) => void set.push(id) };
}

test('with no backups the cookie id is the identity and is written to every store', async () => {
  const stores = [fakeStore(), fakeStore(), fakeStore()];
  const jar = cookieJar();
  const result = await resolveVisitorId({ cookieId: NEW, stores, ...jar });
  await result.saved;
  assert.deepEqual(
    { id: result.id, restored: result.restored, replaced: result.replaced },
    { id: NEW, restored: false, replaced: null }
  );
  for (const store of stores) assert.deepEqual(store.writes, [NEW]);
  assert.deepEqual(jar.set, [], 'the cookie already holds it');
});

test('a backup older than the cookie wins and is restored everywhere', async () => {
  const stores = [fakeStore(), fakeStore(OLD), fakeStore()];
  const jar = cookieJar();
  const result = await resolveVisitorId({ cookieId: NEW, stores, ...jar });
  await result.saved;
  assert.deepEqual(
    { id: result.id, restored: result.restored, replaced: result.replaced },
    { id: OLD, restored: true, replaced: NEW }
  );
  assert.deepEqual(stores[0].writes, [OLD]);
  assert.deepEqual(stores[1].writes, [], 'a store already holding it is not rewritten');
  assert.deepEqual(stores[2].writes, [OLD]);
  assert.deepEqual(jar.set, [OLD]);
});

test('a backup wins even when the cookie is missing', async () => {
  const stores = [fakeStore(OLD)];
  const jar = cookieJar();
  const result = await resolveVisitorId({ cookieId: null, stores, ...jar });
  await result.saved;
  assert.deepEqual(
    { id: result.id, restored: result.restored, replaced: result.replaced },
    { id: OLD, restored: true, replaced: null }
  );
  assert.deepEqual(jar.set, [OLD]);
});

test('when backups disagree the oldest UUIDv7 wins, then the first store', async () => {
  const first = await resolveVisitorId({
    cookieId: NEW,
    stores: [fakeStore(NEW), fakeStore(OLD), fakeStore(V4)],
    setCookie: () => {},
  });
  assert.equal(first.id, OLD);
  const second = await resolveVisitorId({
    cookieId: null,
    stores: [fakeStore(V4), fakeStore(NEW)],
    setCookie: () => {},
  });
  assert.equal(second.id, NEW, 'a time-ordered id beats one without a time');
});

test('an invalid backup is ignored and overwritten', async () => {
  const stores = [fakeStore('anonymous'), fakeStore(NEW.toUpperCase()), fakeStore('')];
  const jar = cookieJar();
  const result = await resolveVisitorId({ cookieId: NEW, stores, ...jar });
  await result.saved;
  assert.equal(result.id, NEW);
  assert.equal(result.restored, false);
  for (const store of stores) assert.deepEqual(store.writes, [NEW]);
});

test('an invalid cookie id is never the identity', async () => {
  const stores = [fakeStore()];
  const result = await resolveVisitorId({
    cookieId: 'x; Domain=evil',
    stores,
    setCookie: () => {},
  });
  await result.saved;
  assert.equal(result.id, null);
  assert.deepEqual(stores[0].writes, [], 'nothing to back up');
});

test('a throwing or rejecting store is skipped', async () => {
  const throwing: IdStore = {
    read: () => {
      throw new Error('SecurityError');
    },
    write: () => {
      throw new Error('SecurityError');
    },
  };
  const rejecting: IdStore = {
    read: () => Promise.reject(new Error('blocked')),
    write: () => Promise.reject(new Error('blocked')),
  };
  const good = fakeStore(OLD);
  const jar = {
    setCookie: () => {
      throw new Error('cookies off');
    },
  };
  const result = await resolveVisitorId({
    cookieId: NEW,
    stores: [throwing, rejecting, good],
    ...jar,
  });
  await result.saved;
  assert.equal(result.id, OLD);
  assert.equal(result.replaced, NEW);
});

test('a store that never answers delays the answer only by the budget, and is not written', async () => {
  const hung: IdStore & { writes: string[] } = {
    writes: [],
    read: () => new Promise(() => {}),
    write: async (id) => void hung.writes.push(id),
  };
  const good = fakeStore();
  const started = Date.now();
  const result = await resolveVisitorId({
    cookieId: NEW,
    stores: [hung, good],
    setCookie: () => {},
    budgetMs: 40,
  });
  const took = Date.now() - started;
  await result.saved;
  assert.equal(result.id, NEW);
  assert.ok(took >= 35 && took < 400, `answered in ${took} ms`);
  assert.deepEqual(hung.writes, [], 'its old value may still be the real one');
  assert.deepEqual(good.writes, [NEW]);
});

test('a write that never finishes still lets the saves settle', async () => {
  const stuck: IdStore = { read: async () => null, write: () => new Promise(() => {}) };
  const result = await resolveVisitorId({
    cookieId: NEW,
    stores: [stuck],
    setCookie: () => {},
    writeMs: 30,
  });
  const started = Date.now();
  await result.saved;
  assert.ok(Date.now() - started < 400);
});

test('localStore keeps the id under `vid`; blocked storage rejects, so it is skipped', async () => {
  const items = new Map<string, string>();
  const store = localStore(() => ({
    getItem: (k) => items.get(k) ?? null,
    setItem: (k, v) => void items.set(k, v),
  }));
  assert.equal(await store.read(), null);
  await store.write(NEW);
  assert.equal(items.get('vid'), NEW);
  assert.equal(await store.read(), NEW);
  const blocked = localStore(() => {
    throw new Error('SecurityError');
  });
  await assert.rejects(Promise.resolve().then(() => blocked.read()));
});

test('cacheStore keeps the id in a synthetic response that is never fetched', async () => {
  const entries = new Map<string, string>();
  const opened: string[] = [];
  const caches = {
    open: async (name: string) => {
      opened.push(name);
      return {
        match: async (url: string) =>
          entries.has(url) ? { text: async () => entries.get(url) ?? '' } : undefined,
        put: async (url: string, response: { text(): Promise<string> }) =>
          void entries.set(url, await response.text()),
      };
    },
  };
  const store = cacheStore(() => caches);
  assert.equal(await store.read(), null);
  await store.write(NEW);
  assert.deepEqual([...entries], [['/__v', NEW]]);
  assert.equal(await store.read(), NEW);
  assert.deepEqual(new Set(opened), new Set(['v']));
});
