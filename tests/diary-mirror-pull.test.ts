// scripts/diary-mirror-pull.mjs brings the diary back from its second copy on
// Backblaze B2: an export and the files of its entries, still encrypted, laid
// out as scripts/diary-recover.mjs reads them (diary.json and photos/<id>).
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { S3Client } from '@aws-sdk/client-s3';
import { DeleteObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { FakeR2 } from '@/tests/helpers/fake-r2';
import { main, pull } from '../scripts/diary-mirror-pull.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(ROOT, 'scripts', 'diary-mirror-pull.mjs');
const BUCKET = 'mirror-bucket';
// The day the pull runs (UTC); an export dated after it was planted.
const TODAY = '2026-12-12';

const E1 = 'entryAAAAAAAAAA1';
const E2 = 'entryBBBBBBBBBB2';
const PHOTO = 'photoAAAAAAAAAA1';
const PART = 'videoPartAAAAAA1';
const TRASHED = 'photoTrashedAAA1';
const PENDING = 'photoPendingAAA1';

const record = (id: string, e: string | null, extra: Record<string, unknown> = {}) => ({
  id,
  v: 1,
  e,
  b: 3,
  t: 'image/jpeg',
  w: 1,
  h: 1,
  at: 1,
  ...extra,
});

/** The diary's recovery record: written once, so every true export holds it. */
const RECOVERY = { v: 1, kid: 'k', epk: 'e', iv: 'i', ct: 'the data key', at: 1 };

const NEWEST = JSON.stringify({
  v: 2,
  exportedAt: '2026-12-12T03:17:00.000Z',
  recovery: RECOVERY,
  keys: {},
  entries: [],
  photos: [
    record(PHOTO, E1),
    record(PART, E1, { t: 'video/mp4', w: 0, h: 0, k: 'v' }),
    // E2 was deleted: its file is in the trash and still belongs to it.
    record(TRASHED, E2),
    record(PENDING, null),
  ],
});
const OLDER = JSON.stringify({
  v: 2,
  exportedAt: '2026-12-10T03:17:00.000Z',
  recovery: RECOVERY,
  keys: {},
  entries: [],
  photos: [record(PHOTO, E1)],
});

const BYTES: Record<string, Uint8Array> = {
  [PHOTO]: new Uint8Array([1, 2, 3, 0, 255]),
  [PART]: new Uint8Array([9, 8, 7, 6]),
  [TRASHED]: new Uint8Array([42]),
  [PENDING]: new Uint8Array([7, 7, 7]),
};

/**
 * The B2 bucket, which keeps every version, holding two exports and every
 * file but those of `without`.
 */
async function mirror({ without = [] as string[] } = {}) {
  const fake = new FakeR2();
  fake.versioned.add(BUCKET);
  const put = (Key: string, Body: string | Uint8Array) =>
    fake.send(new PutObjectCommand({ Bucket: BUCKET, Key, Body }));
  await put('backups/diary-2026-12-10.json', OLDER);
  await put('backups/diary-2026-12-12.json', NEWEST);
  await put('backups/diary-2026-12-12.json.partial', 'not an export');
  for (const [id, body] of Object.entries(BYTES)) {
    if (!without.includes(id)) await put(`diary/photos/${id}`, body);
  }
  // Another bucket's newer export is not this one's.
  await fake.send(
    new PutObjectCommand({
      Bucket: 'other',
      Key: 'backups/diary-2026-12-13.json',
      Body: '{}',
    })
  );
  // What a leaked write key can do: an unversioned delete, B2's hide.
  const hide = (Key: string) =>
    fake.send(new DeleteObjectCommand({ Bucket: BUCKET, Key }));
  return {
    fake,
    put,
    hide,
    storage: { client: fake as unknown as S3Client, bucket: BUCKET },
  };
}

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'diary-mirror-pull-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function quiet(t: TestContext) {
  const out: string[] = [];
  t.mock.method(console, 'log', (line: string) => void out.push(String(line)));
  t.mock.method(console, 'error', (line: string) => void out.push(String(line)));
  return out;
}

const mode = (path: string) => statSync(path).mode & 0o777;

test('pull writes the newest export and every file of an entry, byte for byte, and no pending upload', async (t) => {
  const { storage } = await mirror();
  const dest = join(tempDir(t), 'b2');
  const result = await pull(storage, dest, { today: TODAY });
  assert.deepEqual(result, {
    exportKey: 'backups/diary-2026-12-12.json',
    pulled: 3,
    wanted: 3,
    missing: [],
    unusual: [],
    passedOver: [],
  });
  assert.equal(readFileSync(join(dest, 'diary.json'), 'utf8'), NEWEST);
  assert.deepEqual(
    readdirSync(join(dest, 'photos')).sort(),
    [PART, PHOTO, TRASHED].sort()
  );
  for (const id of [PHOTO, PART, TRASHED]) {
    assert.deepEqual(new Uint8Array(readFileSync(join(dest, 'photos', id))), BYTES[id]);
    assert.equal(mode(join(dest, 'photos', id)), 0o600);
  }
  assert.equal(mode(join(dest, 'diary.json')), 0o600);
  assert.equal(mode(dest), 0o700);
  assert.equal(mode(join(dest, 'photos')), 0o700);
});

test('an entry id that is none, in an export, is never printed', async (t) => {
  const { put, storage } = await mirror();
  const planted = '\u001b[2J';
  const photos = [record(PHOTO, planted), record('Z'.repeat(16), planted)];
  const entries = [{ id: planted, v: 1, iv: 'i', ct: 'c', a: 1 }];
  await put(
    'backups/diary-2026-12-13.json',
    JSON.stringify({ ...JSON.parse(NEWEST), entries, photos })
  );
  const out = quiet(t);
  const dir = tempDir(t);
  assert.equal(await main([join(dir, 'all')], () => storage, '2026-12-13'), 1);
  assert.equal(
    await main([join(dir, 'one'), '--entry', E1], () => storage, '2026-12-13'),
    2
  );
  assert.ok(out.length > 2);
  for (const line of out) assert.match(line, /^[\x20-\x7e]+$/);
});

test('pull --date takes that night export and its files', async (t) => {
  const { storage } = await mirror();
  const dest = join(tempDir(t), 'b2');
  const result = await pull(storage, dest, { today: TODAY, date: '2026-12-10' });
  assert.equal(result.exportKey, 'backups/diary-2026-12-10.json');
  assert.equal(readFileSync(join(dest, 'diary.json'), 'utf8'), OLDER);
  assert.deepEqual(readdirSync(join(dest, 'photos')), [PHOTO]);
});

test('pull --entry takes only the files of those entries', async (t) => {
  const { storage } = await mirror();
  const dest = join(tempDir(t), 'b2');
  const result = await pull(storage, dest, { today: TODAY, entries: [E2] });
  assert.equal(result.pulled, 1);
  assert.deepEqual(readdirSync(join(dest, 'photos')), [TRASHED]);
  const both = join(tempDir(t), 'b2');
  await pull(storage, both, { today: TODAY, entries: [E1, E2] });
  assert.deepEqual(
    readdirSync(join(both, 'photos')).sort(),
    [PART, PHOTO, TRASHED].sort()
  );
});

test('an export dated after today is not the newest', async (t) => {
  const { put, storage } = await mirror();
  await put('backups/diary-2099-01-01.json', JSON.stringify({ v: 2, photos: [] }));
  const dest = join(tempDir(t), 'b2');
  const result = await pull(storage, dest, { today: TODAY });
  assert.equal(result.exportKey, 'backups/diary-2026-12-12.json');
  assert.equal(readFileSync(join(dest, 'diary.json'), 'utf8'), NEWEST);
});

const PLANTED = JSON.stringify({
  ...JSON.parse(NEWEST),
  recovery: { ...RECOVERY, ct: 'another data key' },
  photos: [],
});

test('an export that is not of this diary is passed over for the newest that is, and named', async (t) => {
  const { put, storage } = await mirror();
  await put('backups/diary-2026-12-13.json', PLANTED);
  // Planted over a true night too, and one dated before the first copy.
  await put('backups/diary-2026-12-12.json', PLANTED);
  await put('backups/diary-2020-01-01.json', PLANTED);
  const dest = join(tempDir(t), 'b2');
  const out = quiet(t);
  assert.equal(await main([dest], () => storage, '2026-12-13'), 1);
  assert.equal(readFileSync(join(dest, 'diary.json'), 'utf8'), NEWEST);
  assert.ok(out.includes('pulled backups/diary-2026-12-12.json and 3 of 3 files'));
  const passed = out.filter((line) => line.includes('passed over'));
  assert.equal(passed.length, 2, out.join('\n'));
  assert.match(passed[0], /^backups\/diary-2026-12-13\.json: /);
  assert.match(passed[1], /^backups\/diary-2026-12-12\.json: /);
});

test('--date takes the true version of its night, and refuses a night that has none', async (t) => {
  const { put, storage } = await mirror();
  await put('backups/diary-2026-12-10.json', PLANTED);
  await put('backups/diary-2026-12-11.json', PLANTED);
  const dest = join(tempDir(t), 'b2');
  const out = quiet(t);
  assert.equal(await main([dest, '--date', '2026-12-10'], () => storage, TODAY), 1);
  assert.equal(readFileSync(join(dest, 'diary.json'), 'utf8'), OLDER);
  const none = join(tempDir(t), 'b2');
  assert.equal(await main([none, '--date', '2026-12-11'], () => storage, TODAY), 1);
  assert.equal(existsSync(none), false);
  assert.match(out.join('\n'), /cannot pull: no export of this diary/);
});

test('an unreadable export is passed over too', async (t) => {
  const { put, storage } = await mirror();
  await put('backups/diary-2026-12-12.json', 'not json');
  const dest = join(tempDir(t), 'b2');
  quiet(t);
  assert.equal(await main([dest], () => storage, TODAY), 1);
  assert.equal(readFileSync(join(dest, 'diary.json'), 'utf8'), NEWEST);
});

test('an overwritten file comes back as its first version, and is named', async (t) => {
  const { put, storage } = await mirror();
  await put(`diary/photos/${PHOTO}`, new Uint8Array([6, 6, 6]));
  await put(`diary/photos/${PHOTO}`, new Uint8Array([6, 6, 6, 6]));
  const dest = join(tempDir(t), 'b2');
  const out = quiet(t);
  assert.equal(await main([dest], () => storage, TODAY), 1);
  assert.deepEqual(
    new Uint8Array(readFileSync(join(dest, 'photos', PHOTO))),
    BYTES[PHOTO]
  );
  assert.ok(out.includes('pulled backups/diary-2026-12-12.json and 3 of 3 files'));
  assert.ok(
    out.includes(`diary/photos/${PHOTO}: 3 versions, overwritten: pulled the first`),
    out.join('\n')
  );
});

test('a hidden file is still pulled, and is named', async (t) => {
  const { hide, storage } = await mirror();
  await hide(`diary/photos/${PART}`);
  const dest = join(tempDir(t), 'b2');
  const out = quiet(t);
  assert.equal(await main([dest], () => storage, TODAY), 1);
  assert.deepEqual(new Uint8Array(readFileSync(join(dest, 'photos', PART))), BYTES[PART]);
  assert.ok(
    out.includes(`diary/photos/${PART}: 2 versions, hidden: pulled the first`),
    out.join('\n')
  );
});

test('an overwritten export comes back as its latest version, and is named', async (t) => {
  const { put, storage } = await mirror();
  const later = NEWEST.replace('03:17:00', '03:18:00');
  await put('backups/diary-2026-12-12.json', later);
  const dest = join(tempDir(t), 'b2');
  const out = quiet(t);
  assert.equal(await main([dest], () => storage, TODAY), 1);
  assert.equal(readFileSync(join(dest, 'diary.json'), 'utf8'), later);
  assert.ok(
    out.includes(
      'backups/diary-2026-12-12.json: 2 versions, overwritten: pulled the latest'
    ),
    out.join('\n')
  );
});

test('a hidden export is still found and pulled, and is named', async (t) => {
  const { hide, storage } = await mirror();
  await hide('backups/diary-2026-12-12.json');
  await hide('backups/diary-2026-12-10.json');
  const newest = join(tempDir(t), 'b2');
  const out = quiet(t);
  assert.equal(await main([newest], () => storage, TODAY), 1);
  assert.equal(readFileSync(join(newest, 'diary.json'), 'utf8'), NEWEST);
  assert.ok(
    out.includes('backups/diary-2026-12-12.json: 2 versions, hidden: pulled the latest'),
    out.join('\n')
  );
  const dated = join(tempDir(t), 'b2');
  assert.equal(await main([dated, '--date', '2026-12-10'], () => storage, TODAY), 1);
  assert.equal(readFileSync(join(dated, 'diary.json'), 'utf8'), OLDER);
  assert.ok(
    out.includes('backups/diary-2026-12-10.json: 2 versions, hidden: pulled the latest'),
    out.join('\n')
  );
});

test('versions are read across pages and only of the exact key', async (t) => {
  const { fake, put, storage } = await mirror();
  await put(`diary/photos/${PHOTO}`, new Uint8Array([6, 6, 6]));
  // A longer key sharing the prefix is another file.
  await put(`diary/photos/${PHOTO}x`, new Uint8Array([5]));
  fake.versionsPage = 1;
  const dest = join(tempDir(t), 'b2');
  const out = quiet(t);
  assert.equal(await main([dest], () => storage, TODAY), 1);
  assert.deepEqual(
    new Uint8Array(readFileSync(join(dest, 'photos', PHOTO))),
    BYTES[PHOTO]
  );
  assert.equal(readFileSync(join(dest, 'diary.json'), 'utf8'), NEWEST);
  const named = out.filter((line) => line.includes(' versions, '));
  assert.deepEqual(named, [
    `diary/photos/${PHOTO}: 2 versions, overwritten: pulled the first`,
  ]);
});

test('the CLI exits 1 and says how many came back when an object is missing', async (t) => {
  const { storage } = await mirror({ without: [PART] });
  const dest = join(tempDir(t), 'b2');
  const out = quiet(t);
  assert.equal(await main([dest], () => storage, TODAY), 1);
  assert.ok(
    out.includes('pulled backups/diary-2026-12-12.json and 2 of 3 files'),
    out.join('\n')
  );
  assert.match(out.join('\n'), new RegExp(`missing from the bucket: ${PART}`));
  assert.deepEqual(readdirSync(join(dest, 'photos')).sort(), [PHOTO, TRASHED].sort());
});

test('the CLI exits 0 when every file came back', async (t) => {
  const { storage } = await mirror();
  const dest = join(tempDir(t), 'b2');
  const out = quiet(t);
  assert.equal(await main([dest, '--entry', E1], () => storage, TODAY), 0);
  assert.deepEqual(out, ['pulled backups/diary-2026-12-12.json and 2 of 2 files']);
});

test('an entry id that starts with "-" is taken as an id', async (t) => {
  const DASHED = '-entryDDDDDDDDD4';
  const { put, storage } = await mirror();
  await put(
    'backups/diary-2026-12-11.json',
    JSON.stringify({ ...JSON.parse(NEWEST), photos: [record(PHOTO, DASHED)] })
  );
  const dest = join(tempDir(t), 'b2');
  const out = quiet(t);
  const args = [dest, '--date', '2026-12-11', '--entry', DASHED];
  assert.equal(await main(args, () => storage, TODAY), 0);
  assert.deepEqual(readdirSync(join(dest, 'photos')), [PHOTO]);
  assert.deepEqual(out, ['pulled backups/diary-2026-12-11.json and 1 of 1 files']);
});

test('an export whose ids are not ids, or not v2, is refused and nothing is written', async (t) => {
  const out = quiet(t);
  for (const bad of [
    { ...JSON.parse(NEWEST), photos: [record('../../x', E1)] },
    { ...JSON.parse(NEWEST), v: 1 },
  ]) {
    const { put, storage } = await mirror();
    await put('backups/diary-2026-12-11.json', JSON.stringify(bad));
    const dir = tempDir(t);
    const dest = join(dir, 'b2');
    out.length = 0;
    assert.equal(await main([dest, '--date', '2026-12-11'], () => storage, TODAY), 1);
    assert.deepEqual(out, [
      'cannot pull: backups/diary-2026-12-11.json is not a v2 diary export',
    ]);
    assert.equal(existsSync(dest), false);
    // Where ../../x would have landed from <dest>/photos.
    assert.equal(existsSync(join(dir, 'x')), false);
    assert.deepEqual(readdirSync(dir), []);
  }
});

test('the CLI exits 2 on bad usage, a used dest or an entry with no files, and writes nothing', async (t) => {
  const { storage } = await mirror();
  const dir = tempDir(t);
  const dest = join(dir, 'b2');
  quiet(t);
  const cli = (args: string[]) => main(args, () => storage, TODAY);
  assert.equal(await cli([]), 2);
  assert.equal(await cli([dest, 'extra']), 2);
  assert.equal(await cli([dest, '--date', '12/10/2026']), 2);
  assert.equal(await cli([dest, '--entry', '../../etc']), 2);
  assert.equal(await cli([dest, '--entry', '-x']), 2);
  assert.equal(await cli([dest, '--entry', 'entryCCCCCCCCCC3']), 2);
  assert.equal(await cli([dest, '--entry', PENDING]), 2);
  assert.equal(existsSync(dest), false);
  mkdirSync(dest);
  writeFileSync(join(dest, 'kept'), 'x');
  assert.equal(await cli([dest]), 2);
  assert.deepEqual(readdirSync(dest), ['kept']);
});

test('the CLI exits 1 when the night asked for has no export', async (t) => {
  const { storage } = await mirror();
  const dest = join(tempDir(t), 'b2');
  const out = quiet(t);
  assert.equal(await main([dest, '--date', '2026-12-11'], () => storage, TODAY), 1);
  assert.match(out.join('\n'), /no export backups\/diary-2026-12-11\.json in the bucket/);
});

test('the CLI asks for the mirror variables when they are not set', (t) => {
  const dest = join(tempDir(t), 'b2');
  // The child sees only PATH, as when no secret is set. The
  // cast is for Next's ProcessEnv typing, which makes NODE_ENV required.
  const env: Record<string, string> = { PATH: process.env.PATH ?? '' };
  const run = spawnSync(process.execPath, [SCRIPT, dest], {
    cwd: tmpdir(),
    env: env as NodeJS.ProcessEnv,
    encoding: 'utf8',
  });
  assert.equal(run.status, 1);
  assert.match(
    run.stderr,
    /DIARY_MIRROR_ENDPOINT, _REGION, _BUCKET, _KEY_ID and _APPLICATION_KEY/
  );
  assert.equal(existsSync(dest), false);
});
