// lib/writings/store.ts against an in-memory Upstash: the round trip, the cap,
// and the at-rest sealing (Redis alone reads nothing; a value moved to another
// id does not open).
import { afterEach, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { stub } from '@/tests/alias-hook.mjs';
import { setRedis } from '@/tests/fakes/redis';
import { FakeWritingsRedis } from '@/tests/helpers/fake-writings-redis';

const fake = new FakeWritingsRedis();
stub('@/lib/redis', '@/tests/fakes/redis');
setRedis(fake);

const KEY = Buffer.alloc(32, 9).toString('base64');

// Dynamic: the stub above must be in place before the store loads lib/redis,
// and static imports are hoisted above it.
const store = await import('@/lib/writings/store');
const {
  WRITINGS_MAX,
  WritingSealError,
  WritingsNotConfiguredError,
  createWriting,
  deleteWriting,
  getWriting,
  listWritings,
  updateWriting,
} = store;

let now = Date.parse('2026-12-18T10:00:00.000Z');

beforeEach(() => {
  fake.reset();
  process.env.WRITINGS_KEY = KEY;
  mock.timers.enable({ apis: ['Date'], now });
});

afterEach(() => {
  delete process.env.WRITINGS_KEY;
  mock.timers.reset();
  mock.restoreAll();
});

function tick(): void {
  now += 1000;
  mock.timers.setTime(now);
}

async function create(title: string, body: string): Promise<string> {
  const out = await createWriting({ title, body });
  assert.notEqual(out, 'full');
  if (out === 'full') throw new Error('full');
  return out.id;
}

test('create, get, list newest first, update, delete', async () => {
  const a = await create('first', 'alpha body');
  tick();
  const b = await create('second', 'beta body');
  assert.match(a, /^[0-9a-f-]{36}$/);

  const got = await getWriting(a);
  assert.equal(got?.title, 'first');
  assert.equal(got?.body, 'alpha body');
  assert.equal(got?.createdAt, got?.updatedAt);

  assert.deepEqual(
    (await listWritings()).map((w) => w.id),
    [b, a]
  );

  tick();
  assert.equal(await updateWriting(a, { title: 'first, edited', body: 'new' }), true);
  const edited = await getWriting(a);
  assert.equal(edited?.title, 'first, edited');
  assert.equal(edited?.body, 'new');
  assert.equal(edited?.createdAt, got?.createdAt);
  assert.ok(Date.parse(edited!.updatedAt) > Date.parse(got!.updatedAt));
  const list = await listWritings();
  assert.deepEqual(
    list.map((w) => [w.id, w.title]),
    [
      [a, 'first, edited'],
      [b, 'second'],
    ]
  );

  assert.equal(await deleteWriting(a), true);
  assert.equal(await getWriting(a), null);
  assert.deepEqual(
    (await listWritings()).map((w) => w.id),
    [b]
  );
  assert.equal(await deleteWriting(a), false);
});

test('update and get of a missing note', async () => {
  const id = crypto.randomUUID();
  assert.equal(await updateWriting(id, { title: 't', body: '' }), false);
  assert.equal(await getWriting(id), null);
  assert.equal(fake.strings.size, 0);
});

test('an empty store lists nothing', async () => {
  assert.deepEqual(await listWritings(), []);
});

test(`the store refuses note ${WRITINGS_MAX + 1} with 'full'`, async () => {
  const index = new Map<string, number>();
  for (let i = 0; i < WRITINGS_MAX - 1; i++) index.set(`id-${i}`, i);
  fake.zsets.set('writings:index', index);
  await create('the last one that fits', '');
  assert.equal(await createWriting({ title: 'one too many', body: '' }), 'full');
  assert.equal(fake.zsets.get('writings:index')?.size, WRITINGS_MAX);
});

test('stored values never contain the plaintext', async () => {
  const id = await create('secret title words', 'secret body words');
  const stored = [
    ...fake.strings.values(),
    ...[...fake.hashes.values()].flatMap((h) => [...h.values()]),
  ].join('\n');
  assert.ok(stored.length > 0);
  assert.doesNotMatch(stored, /secret/);
  assert.match(fake.strings.get(`writings:note:${id}`) ?? '', /^v1\.[\w-]{16}\.[\w-]+$/);
});

test('ciphertext swapped between two ids fails to open and is skipped by list', async () => {
  const a = await create('title alpha', 'body alpha');
  tick();
  const b = await create('title bravo', 'body bravo');
  tick();
  const c = await create('title charlie', 'body charlie');

  const swap = (map: Map<string, string>, x: string, y: string) => {
    const vx = map.get(x)!;
    map.set(x, map.get(y)!);
    map.set(y, vx);
  };
  swap(fake.strings, `writings:note:${a}`, `writings:note:${b}`);
  swap(fake.hashes.get('writings:titles')!, a, b);

  const errors = mock.method(console, 'error', () => {});
  await assert.rejects(getWriting(a), WritingSealError);
  await assert.rejects(getWriting(b), WritingSealError);
  assert.deepEqual(
    (await listWritings()).map((w) => w.id),
    [c]
  );
  // Logged by id only, never the content.
  const logged = errors.mock.calls.map((call) => String(call.arguments[0])).join('\n');
  assert.ok(logged.includes(a));
  // Not hex, so an id in the log line cannot match by accident.
  assert.doesNotMatch(logged, /alpha|bravo/);
});

test('a note sealed under another key fails to open', async () => {
  const id = await create('t', 'b');
  process.env.WRITINGS_KEY = Buffer.alloc(32, 1).toString('base64');
  await assert.rejects(getWriting(id), WritingSealError);
});

test('a tampered value fails to open', async () => {
  const id = await create('t', 'b');
  const key = `writings:note:${id}`;
  // Flip one bit of the ciphertext itself (not a base64 character, whose low
  // bits may be padding that decodes to the same bytes).
  const [version, iv, ct] = fake.strings.get(key)!.split('.');
  const bytes = Buffer.from(ct!, 'base64url');
  bytes[0]! ^= 1;
  fake.strings.set(key, `${version}.${iv}.${bytes.toString('base64url')}`);
  await assert.rejects(getWriting(id), WritingSealError);
  fake.strings.set(key, 'not sealed');
  await assert.rejects(getWriting(id), WritingSealError);
});

test('no key: every call refuses as not configured', async () => {
  delete process.env.WRITINGS_KEY;
  await assert.rejects(listWritings(), WritingsNotConfiguredError);
  await assert.rejects(
    createWriting({ title: 't', body: '' }),
    WritingsNotConfiguredError
  );
});
