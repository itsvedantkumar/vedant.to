// Storing a photo or audio file (lib/diary/photos.ts savePhoto, discardPending;
// lib/diary/store.ts dropPendingPhoto, releasePhotoBudget) against the
// in-memory Redis and R2: a file is sealed under the label its type picks,
// and a save that fails at R2, or a file an entry was refused with, leaves
// nothing that counts against the connection; when its object cannot be
// deleted either, only its record waits for the purge. The bytes are synthetic.
import { afterEach, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { stub } from '@/tests/alias-hook.mjs';
import { setR2 } from '@/tests/fakes/r2';
import { setRedis } from '@/tests/fakes/redis';
import { FakeR2 } from '@/tests/helpers/fake-r2';
import { FakeRedis } from '@/tests/helpers/fake-upstash';
import {
  audioAad,
  entryAad,
  generateRecoveryKeyPair,
  importDataKey,
  kekFromPrf,
  newDataKeyBytes,
  newEntryId,
  openBytes,
  photoAad,
  seal,
  wrapForPasskey,
  wrapForRecovery,
} from '@/lib/diary/crypto.mjs';

const fake = new FakeRedis();
const r2 = new FakeR2();
stub('@/lib/redis', '@/tests/fakes/redis');
stub('@/lib/r2', '@/tests/fakes/r2');
setRedis(fake);
setR2(r2);

// Dynamic, not static: the stubs above have to be in place first.
const store = await import('@/lib/diary/store');
const { discardPending, photoObjectKey, photoStorage, purgeStalePhotos, savePhoto } =
  await import('@/lib/diary/photos');

const BUCKET = 'diary-backups';
const AGENT = 'A'.repeat(16);
const CID = 'c'.repeat(43);

let key: CryptoKey;

beforeEach(async () => {
  fake.reset();
  r2.reset();
  process.env.R2_BACKUP_BUCKET_NAME = BUCKET;
  const raw = newDataKeyBytes();
  const { publicJwk } = await generateRecoveryKeyPair();
  await fake.hset('diary:cred-cids', { [CID]: 'passkey' });
  await store.initDiary(
    CID,
    await wrapForPasskey(await kekFromPrf(new Uint8Array(32)), raw, CID),
    await wrapForRecovery(publicJwk, raw),
    'm'.repeat(43)
  );
  key = await importDataKey(raw);
});

afterEach(() => {
  mock.restoreAll();
  delete process.env.R2_BACKUP_BUCKET_NAME;
});

function storage() {
  const configured = photoStorage();
  assert.ok(configured);
  return configured;
}

type File = {
  bytes: Uint8Array<ArrayBuffer>;
  t: 'audio/ogg' | 'image/jpeg';
  w: number;
  h: number;
};

// Synthetic bytes: nothing here sniffs them.
const audio = (n = 300): File => ({
  bytes: new Uint8Array(n).fill(7),
  t: 'audio/ogg',
  w: 0,
  h: 0,
});
const photo = (n = 200): File => ({
  bytes: new Uint8Array(n).fill(9),
  t: 'image/jpeg',
  w: 3,
  h: 2,
});

/** Everything a stored file counts against: records, pending, bytes, budget. */
function counted() {
  return {
    records: Object.fromEntries(fake.hashes.get('diary:photos') ?? []),
    pending: Object.fromEntries(fake.zsets.get('diary:photo-pending') ?? []),
    bytes: Number(fake.strings.get('diary:photo-bytes') ?? 0),
    budget: Object.fromEntries(fake.zsets.get(`diary:photo-budget:${AGENT}`) ?? []),
  };
}

async function saved(file: File) {
  const got = await savePhoto(storage(), key, file, AGENT);
  assert.ok(got.ok);
  return got.ref.id;
}

/** An entry that claims the pending files `ids`, as add_entry stores one. */
async function claim(ids: string[]) {
  const id = newEntryId();
  const at = Date.now();
  const sealed = await seal(key, '{"v":1,"text":"x"}', entryAad(id));
  assert.equal(await store.addEntry(id, at, sealed, ids), 'added');
}

test('an audio file is stored byte for byte, sealed under the audio label its type picks', async () => {
  const file = audio();
  const got = await savePhoto(storage(), key, file, AGENT);
  assert.ok(got.ok);
  assert.deepEqual(got.ref, { id: got.ref.id, t: 'audio/ogg', w: 0, h: 0 });
  const body = r2.objects.get(`${BUCKET}/${photoObjectKey(got.ref.id)}`);
  assert.ok(body);
  assert.deepEqual(await openBytes(key, body, audioAad(got.ref.id)), file.bytes);
  await assert.rejects(openBytes(key, body, photoAad(got.ref.id)));
  const record = await store.pendingPhoto(got.ref.id);
  assert.equal(record?.t, 'audio/ogg');
  assert.equal(record?.b, body.length);
});

test('a photo is still sealed under the photo label', async () => {
  const file = photo();
  const got = await savePhoto(storage(), key, file, AGENT);
  assert.ok(got.ok);
  const body = r2.objects.get(`${BUCKET}/${photoObjectKey(got.ref.id)}`);
  assert.ok(body);
  assert.deepEqual(await openBytes(key, body, photoAad(got.ref.id)), file.bytes);
});

test('a failed R2 write leaves nothing: no record, no pending, no bytes, no budget', async () => {
  const kept = await saved(photo());
  const before = counted();
  const logged = mock.method(console, 'error', () => {});
  r2.putsFail = true;
  const got = await savePhoto(storage(), key, audio(), AGENT);
  assert.deepEqual(got, { ok: false, why: 'storage' });
  assert.deepEqual(counted(), before);
  assert.deepEqual([...r2.objects.keys()], [`${BUCKET}/${photoObjectKey(kept)}`]);
  // The object is deleted in case the write landed after all.
  assert.equal(r2.deletes.length, 1);
  assert.match(r2.deletes[0], /^diary-backups\/diary\/photos\/[A-Za-z0-9_-]{16}$/);
  assert.deepEqual(
    logged.mock.calls.map((c) => c.arguments),
    [['[diary] file store failed (ServiceUnavailable)']]
  );
});

test('a failed drop after a failed write is swallowed; the purge has the rest', async () => {
  mock.method(console, 'error', () => {});
  r2.putsFail = true;
  const realEval = fake.eval.bind(fake);
  const evals = mock.method(
    fake,
    'eval',
    async (script: string, keys: string[], args: string[]) => {
      if (script === store.DROP_PHOTO_LUA) throw new Error('redis down');
      return realEval(script, keys, args);
    }
  );
  const got = await savePhoto(storage(), key, audio(), AGENT);
  assert.deepEqual(got, { ok: false, why: 'storage' });
  // The object went, then the drop was tried and failed.
  assert.equal(r2.deletes.length, 1);
  assert.equal(
    evals.mock.calls.filter((c) => c.arguments[0] === store.DROP_PHOTO_LUA).length,
    1
  );
  // The record stays pending, so the purge removes it after 65 minutes.
  assert.equal(Object.keys(counted().pending).length, 1);
});

test('when the object cannot be deleted either, the budget is released at once and the record waits for the purge', async () => {
  await claim([await saved(photo())]);
  const before = counted();
  mock.method(console, 'error', () => {});
  r2.putsFail = true;
  r2.deletesFail = true;
  const got = await savePhoto(storage(), key, audio(), AGENT);
  assert.deepEqual(got, { ok: false, why: 'storage' });
  const during = counted();
  // Dropping the record now would orphan an object the write may have left,
  // so it stays pending and its bytes count against the cap until the purge;
  // the connection's daily budget gets them back at once.
  const [left] = Object.keys(during.pending);
  assert.ok(left);
  assert.equal(during.bytes, before.bytes + JSON.parse(during.records[left]).b);
  assert.deepEqual(during.budget, before.budget);
  // R2 answers again; 66 minutes later the purge deletes the object, then
  // forgets the record: everything is as before the refused save.
  r2.putsFail = false;
  r2.deletesFail = false;
  r2.deletes.length = 0;
  const purged = await purgeStalePhotos(storage(), Date.now() + 66 * 60_000, 20, {
    trash: false,
  });
  assert.deepEqual(purged, { purged: 1, failed: 0 });
  assert.deepEqual(r2.deletes, [`${BUCKET}/${photoObjectKey(left)}`]);
  assert.deepEqual(counted(), before);
});

test('releasePhotoBudget takes one file out of its connection’s budget, nothing else', async () => {
  const a = await saved(audio());
  const b = await saved(audio(400));
  const before = counted();
  const bytesOf = (id: string) => JSON.parse(before.records[id]).b as number;
  assert.equal(await store.releasePhotoBudget(a, bytesOf(a), 'another agent'), false);
  assert.equal(await store.releasePhotoBudget(a, bytesOf(a) + 1, AGENT), false);
  assert.deepEqual(counted(), before);
  assert.equal(await store.releasePhotoBudget(a, bytesOf(a), AGENT), true);
  assert.equal(await store.releasePhotoBudget(a, bytesOf(a), AGENT), false);
  assert.deepEqual(counted(), {
    ...before,
    budget: { [`${b}:${bytesOf(b)}`]: before.budget[`${b}:${bytesOf(b)}`] },
  });
});

test('a Redis failure while saving still throws', async () => {
  const realEval = fake.eval.bind(fake);
  mock.method(fake, 'eval', async (script: string, keys: string[], args: string[]) => {
    if (script === store.ADD_PHOTO_LUA) throw new Error('redis down');
    return realEval(script, keys, args);
  });
  await assert.rejects(savePhoto(storage(), key, audio(), AGENT), /redis down/);
  assert.equal(r2.puts.length, 0);
});

test('dropPendingPhoto undoes a pending upload and never touches a claimed one', async () => {
  const before = counted();
  const dropped = await saved(audio());
  const claimed = await saved(photo());
  const afterClaimed = counted();
  await claim([claimed]);
  const withEntry = counted();
  assert.equal(await store.dropPendingPhoto(dropped, 'another agent'), false);
  assert.equal(await store.dropPendingPhoto(dropped, AGENT), true);
  assert.equal(await store.dropPendingPhoto(dropped, AGENT), false);
  assert.equal(await store.dropPendingPhoto(claimed, AGENT), false);
  assert.equal(await store.dropPendingPhoto('Z'.repeat(16), AGENT), false);
  const now = counted();
  assert.equal(now.records[dropped], undefined);
  assert.equal(now.pending[dropped], undefined);
  assert.equal(now.records[claimed], withEntry.records[claimed]);
  assert.equal(
    now.bytes,
    afterClaimed.bytes - (before.bytes + JSON.parse(afterClaimed.records[dropped]).b)
  );
  assert.deepEqual(
    Object.keys(now.budget),
    Object.keys(withEntry.budget).filter((m) => !m.startsWith(`${dropped}:`))
  );
});

test('discardPending drops pending files and their objects, never a claimed one', async () => {
  const a = await saved(audio());
  const b = await saved(audio(400));
  const claimed = await saved(photo());
  await claim([claimed]);
  r2.deletes.length = 0;
  const sent = mock.method(r2, 'send');
  await discardPending(storage(), [a, b, claimed], AGENT);
  const now = counted();
  assert.deepEqual(Object.keys(now.records), [claimed]);
  assert.deepEqual(now.pending, {});
  assert.equal(now.bytes, JSON.parse(now.records[claimed]).b);
  assert.deepEqual([...r2.objects.keys()], [`${BUCKET}/${photoObjectKey(claimed)}`]);
  assert.deepEqual(
    r2.deletes.sort(),
    [a, b].map((id) => `${BUCKET}/${photoObjectKey(id)}`).sort()
  );
  assert.equal(sent.mock.callCount(), 1, 'one DeleteObjects call');
});

test('discardPending whose deletes fail releases the budget at once; the records wait for the purge', async () => {
  mock.method(console, 'error', () => {});
  // The whole DeleteObjects call fails.
  const a = await saved(audio());
  r2.deletesFail = true;
  await discardPending(storage(), [a], AGENT);
  assert.ok(counted().pending[a]);
  assert.ok(counted().records[a]);
  assert.deepEqual(counted().budget, {});
  r2.deletesFail = false;
  // One key refused, the other deleted.
  const refused = await saved(audio());
  const fine = await saved(audio());
  r2.refusedDeletes.add(`${BUCKET}/${photoObjectKey(refused)}`);
  await discardPending(storage(), [refused, fine], AGENT);
  const now = counted();
  assert.ok(now.pending[refused]);
  assert.equal(now.pending[fine], undefined);
  assert.deepEqual(now.budget, {});
  assert.equal(
    now.bytes,
    JSON.parse(now.records[a]).b + JSON.parse(now.records[refused]).b
  );
});

test('discardPending never throws, whatever fails; each failure is logged', async () => {
  const logged = mock.method(console, 'error', () => {});
  const a = await saved(audio());
  r2.deletesFail = true;
  await discardPending(storage(), [a], AGENT);
  // Its object may still be there, so its record stays for the purge, which
  // deletes the object before it forgets the record.
  assert.ok(counted().pending[a]);
  r2.deletesFail = false;
  const refused = await saved(audio());
  const fine = await saved(audio());
  r2.refusedDeletes.add(`${BUCKET}/${photoObjectKey(refused)}`);
  await discardPending(storage(), [refused, fine], AGENT);
  assert.ok(counted().pending[refused]);
  assert.equal(counted().pending[fine], undefined);
  const b = await saved(audio());
  mock.method(fake, 'eval', async () => {
    throw new Error('redis down');
  });
  await discardPending(storage(), [b], AGENT);
  await discardPending(storage(), [], AGENT);
  assert.deepEqual(
    logged.mock.calls.map((c) => c.arguments),
    [
      ['[diary] discarding files failed'],
      ['[diary] discarding files failed'],
      ['[diary] discarding files failed'],
    ]
  );
});
