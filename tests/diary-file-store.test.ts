// Storing a photo or audio file (lib/diary/photos.ts savePhoto, discardPending;
// lib/diary/store.ts dropPendingPhoto) against the in-memory Redis and R2: a
// file is sealed under the label its type picks, and a save that fails at R2,
// or a file an entry was refused with, leaves no record, pending entry, bytes
// or budget behind, even when its object cannot be deleted. The bytes are
// synthetic.
import { afterEach, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { DeleteObjectsCommand } from '@aws-sdk/client-s3';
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
  videoAad,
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
const {
  discardPending,
  missingFiles,
  photoObjectKey,
  photoStorage,
  savePhoto,
  storeSealed,
} = await import('@/lib/diary/photos');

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
  fake.hsetRaw('diary:agents', AGENT, '{}');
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

test('a video part is sealed under the video label and its record marked `k: "v"`', async () => {
  const bytes = new Uint8Array(500).fill(5);
  const got = await savePhoto(
    storage(),
    key,
    { bytes, t: 'video/mp4', w: 0, h: 0, k: 'v' },
    AGENT
  );
  assert.ok(got.ok);
  const { id } = got.ref;
  const body = r2.objects.get(`${BUCKET}/${photoObjectKey(id)}`);
  assert.ok(body);
  assert.deepEqual(await openBytes(key, body, videoAad(id)), bytes);
  await assert.rejects(openBytes(key, body, audioAad(id)));
  await assert.rejects(openBytes(key, body, photoAad(id)));
  assert.match(counted().records[id], /,"k":"v"}$/);
  assert.equal((await store.pendingPhoto(id))?.k, 'v');
  // A photo or an audio file carries no kind marker at all.
  const plain = await saved(photo());
  const sound = await saved(audio());
  assert.doesNotMatch(counted().records[plain], /"k"/);
  assert.doesNotMatch(counted().records[sound], /"k"/);
});

test('storeSealed stores the sealed body as given, pending for its uploader', async () => {
  const id = newEntryId();
  const body = new Uint8Array(4096).fill(3);
  const got = await storeSealed(
    storage(),
    { id, body, t: 'video/webm', w: 0, h: 0, k: 'v' },
    store.OWNER_UPLOADER
  );
  assert.deepEqual(got, { ok: true });
  assert.deepEqual(r2.objects.get(`${BUCKET}/${photoObjectKey(id)}`), body);
  const record = await store.pendingPhoto(id);
  assert.deepEqual(
    { b: record?.b, t: record?.t, k: record?.k },
    { b: 4096, t: 'video/webm', k: 'v' }
  );
  // Counted against the owner's own daily budget, not an agent's.
  const budget = fake.zsets.get('diary:photo-budget:owner');
  assert.deepEqual([...(budget?.keys() ?? [])], [`${id}:4096`]);
});

test('storeSealed never overwrites a stored file: a taken id answers before any write', async () => {
  const id = newEntryId();
  const first = new Uint8Array(100).fill(1);
  const file = { id, t: 'image/jpeg' as const, w: 4, h: 3 };
  assert.deepEqual(
    await storeSealed(storage(), { ...file, body: first }, store.OWNER_UPLOADER),
    { ok: true }
  );
  const before = counted();
  const puts = r2.puts.length;
  assert.deepEqual(
    await storeSealed(
      storage(),
      { ...file, body: new Uint8Array(200).fill(2) },
      store.OWNER_UPLOADER
    ),
    { ok: false, why: 'exists' }
  );
  assert.equal(r2.puts.length, puts);
  assert.deepEqual(r2.objects.get(`${BUCKET}/${photoObjectKey(id)}`), first);
  assert.deepEqual(counted().records, before.records);
  assert.equal(counted().bytes, before.bytes);
});

test('storeSealed whose R2 write fails leaves no record, pending entry, bytes or budget', async () => {
  mock.method(console, 'error', () => {});
  const before = counted();
  r2.putsFail = true;
  const id = newEntryId();
  const got = await storeSealed(
    storage(),
    { id, body: new Uint8Array(64), t: 'video/mp4', w: 0, h: 0, k: 'v' },
    store.OWNER_UPLOADER
  );
  assert.deepEqual(got, { ok: false, why: 'storage' });
  assert.deepEqual(counted(), before);
  assert.equal(fake.zsets.get('diary:photo-budget:owner')?.size ?? 0, 0);
  assert.equal(r2.objects.size, 0);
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
  assert.equal(
    evals.mock.calls.filter((c) => c.arguments[0] === store.DROP_PHOTO_LUA).length,
    1
  );
  // The record stays pending, so the purge deletes the object, then forgets
  // the record, after 65 minutes; nothing is deleted now.
  assert.equal(Object.keys(counted().pending).length, 1);
  assert.equal(r2.deletes.length, 0);
});

test('R2 fully down (write and delete fail): still no record, pending entry, bytes or budget', async () => {
  await claim([await saved(photo())]);
  const before = counted();
  mock.method(console, 'error', () => {});
  r2.putsFail = true;
  r2.deletesFail = true;
  const got = await savePhoto(storage(), key, audio(), AGENT);
  assert.deepEqual(got, { ok: false, why: 'storage' });
  // Had the write landed after all, its ciphertext would stay in R2 with no
  // record, counting toward no cap: the cost of never keeping a record the
  // agent was told was not saved.
  assert.deepEqual(counted(), before);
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

test('discardPending whose deletes fail still leaves no record, pending entry, bytes or budget', async () => {
  mock.method(console, 'error', () => {});
  const before = counted();
  // The whole DeleteObjects call fails.
  const a = await saved(audio());
  r2.deletesFail = true;
  await discardPending(storage(), [a], AGENT);
  assert.deepEqual(counted(), before);
  r2.deletesFail = false;
  // One key refused, the other deleted.
  const refused = await saved(audio());
  const fine = await saved(audio());
  r2.refusedDeletes.add(`${BUCKET}/${photoObjectKey(refused)}`);
  await discardPending(storage(), [refused, fine], AGENT);
  assert.deepEqual(counted(), before);
});

test('an entry that claims the files while they are discarded never loses their bytes', async () => {
  // add_entry discards its link files when addEntry throws, and a script call
  // that timed out on our side can still land on Redis during the discard.
  // Whichever way the race goes, an entry that holds a file holds its bytes.
  const a = await saved(audio());
  const entry = newEntryId();
  let claimed: string | undefined;
  const realSend = r2.send.bind(r2);
  mock.method(r2, 'send', async (cmd: unknown) => {
    if (claimed === undefined && cmd instanceof DeleteObjectsCommand) {
      const sealed = await seal(key, '{"v":1,"text":"x"}', entryAad(entry));
      claimed = await store.addEntry(entry, Date.now(), sealed, [a]);
    }
    return realSend(cmd);
  });
  await discardPending(storage(), [a], AGENT);
  assert.ok(claimed);
  if (claimed === 'added') assert.ok(r2.objects.has(`${BUCKET}/${photoObjectKey(a)}`));
  else assert.equal(claimed, 'photo-gone');
});

test('discardPending never throws, whatever fails; each failure is logged', async () => {
  const logged = mock.method(console, 'error', () => {});
  const a = await saved(audio());
  r2.deletesFail = true;
  await discardPending(storage(), [a], AGENT);
  r2.deletesFail = false;
  const refused = await saved(audio());
  r2.refusedDeletes.add(`${BUCKET}/${photoObjectKey(refused)}`);
  await discardPending(storage(), [refused], AGENT);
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

test('missingFiles names the files whose object is absent or another size, asking 16 at a time', async () => {
  const files = Array.from({ length: 40 }, (_, i) => ({ id: newEntryId(), b: 100 + i }));
  for (const [i, { id, b }] of files.entries()) {
    // Every fifth is never written; every seventh is a byte short.
    if (i % 5 === 0) continue;
    r2.objects.set(`${BUCKET}/${photoObjectKey(id)}`, new Uint8Array(i % 7 ? b : b - 1));
  }
  let inFlight = 0;
  let most = 0;
  const realSend = r2.send.bind(r2);
  mock.method(r2, 'send', async (cmd: unknown) => {
    most = Math.max(most, ++inFlight);
    // One turn of the microtask queue: every request already started is
    // still in flight while the next ones are asked.
    await Promise.resolve();
    try {
      return await realSend(cmd);
    } finally {
      inFlight--;
    }
  });
  const missing = await missingFiles(storage(), files);
  assert.deepEqual(
    missing,
    files.filter((_, i) => i % 5 === 0 || i % 7 === 0).map((f) => f.id)
  );
  assert.equal(most, 16);
  assert.deepEqual(await missingFiles(storage(), []), []);

  r2.headsFail = true;
  await assert.rejects(missingFiles(storage(), files.slice(1, 2)), {
    name: 'InternalError',
  });
});
