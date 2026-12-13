// The diary's second copy (lib/diary/mirror.ts mirrorDiary): every nightly
// export and every file an entry claims, copied from R2 to the mirror bucket
// under the same key, with nothing ever deleted. Two in-memory S3 stores stand
// in for R2 and B2; the bytes are synthetic.
import { afterEach, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setImmediate as nextTurn } from 'node:timers/promises';
import {
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { FakeR2 } from '@/tests/helpers/fake-r2';
import { mirrorDiary } from '@/lib/diary/mirror';
import { diaryMirrorEnv } from '@/lib/env';

const r2 = new FakeR2();
const b2 = new FakeR2();
const source = { client: r2 as unknown as S3Client, bucket: 'src' };
const target = { client: b2 as unknown as S3Client, bucket: 'dst' };

const LATER = () => Date.now() + 60_000;
const bytesOf = (seed: number, length = 40) =>
  Uint8Array.from({ length }, (_, i) => (i * 13 + seed) & 0xff);

/** Puts `bytes` straight into a store, as an earlier write would have. */
function place(store: FakeR2, bucket: string, key: string, bytes: Uint8Array) {
  store.objects.set(`${bucket}/${key}`, new Uint8Array(bytes));
}

/** Every key the target holds, without its bucket. */
const targetKeys = () =>
  [...b2.objects.keys()].map((at) => at.slice('dst/'.length)).sort();

function sameIn(key: string): boolean {
  const a = r2.objects.get(`src/${key}`);
  const b = b2.objects.get(`dst/${key}`);
  return !!a && !!b && Buffer.from(a).equals(Buffer.from(b));
}

beforeEach(() => {
  r2.reset();
  b2.reset();
});

afterEach(() => {
  mock.restoreAll();
});

/** Two exports, two claimed files, an unclaimed upload and stray objects. */
function seed() {
  place(r2, 'src', 'backups/diary-2026-12-01.json', bytesOf(1));
  place(r2, 'src', 'backups/diary-2026-12-02.json', bytesOf(2));
  place(r2, 'src', 'diary/photos/AAAAAAAAAAAAAAAA', bytesOf(3, 500));
  place(r2, 'src', 'diary/photos/BBBBBBBBBBBBBBBB', bytesOf(4, 900));
  // An upload no entry claimed, a stray export name and a repo tarball.
  place(r2, 'src', 'diary/photos/CCCCCCCCCCCCCCCC', bytesOf(5));
  place(r2, 'src', 'backups/diary-latest.json', bytesOf(6));
  place(r2, 'src', 'backups/repo-2026-12-02.tar.gz', bytesOf(7));
  // DDDD… is claimed but its object is gone from R2: nothing to copy.
  return ['AAAAAAAAAAAAAAAA', 'BBBBBBBBBBBBBBBB', 'DDDDDDDDDDDDDDDD'];
}

const WANTED = [
  'backups/diary-2026-12-01.json',
  'backups/diary-2026-12-02.json',
  'diary/photos/AAAAAAAAAAAAAAAA',
  'diary/photos/BBBBBBBBBBBBBBBB',
];

test('copies every export and every claimed file, byte for byte, and nothing else', async () => {
  const ids = seed();
  const result = await mirrorDiary(source, target, ids, LATER());
  assert.deepEqual(result, {
    files: 4,
    copied: 4,
    bytes: 40 + 40 + 500 + 900,
    pending: 0,
    failed: 0,
    error: null,
  });
  assert.deepEqual(targetKeys(), WANTED);
  for (const key of WANTED) assert.ok(sameIn(key), key);
  // Newest export first, then the files in claim order.
  assert.deepEqual(
    b2.puts.map((p) => p.Key),
    [
      'backups/diary-2026-12-02.json',
      'backups/diary-2026-12-01.json',
      'diary/photos/AAAAAAAAAAAAAAAA',
      'diary/photos/BBBBBBBBBBBBBBBB',
    ]
  );
});

test('each upload carries the MD5 of its bytes and a fixed content type', async () => {
  await mirrorDiary(source, target, seed(), LATER());
  for (const put of b2.puts) {
    assert.equal(put.Bucket, 'dst');
    const body = put.Body as Uint8Array;
    assert.equal(
      put.ContentMD5,
      createHash('md5').update(body).digest('base64'),
      put.Key
    );
    assert.equal(
      put.ContentType,
      put.Key.startsWith('backups/') ? 'application/json' : 'application/octet-stream'
    );
  }
});

test('a second run copies nothing', async () => {
  const ids = seed();
  await mirrorDiary(source, target, ids, LATER());
  b2.puts.length = 0;
  const again = await mirrorDiary(source, target, ids, LATER());
  assert.deepEqual(again, {
    files: 4,
    copied: 0,
    bytes: 0,
    pending: 0,
    failed: 0,
    error: null,
  });
  assert.equal(b2.puts.length, 0);
});

test('a copy that is missing, hidden or different is copied again', async () => {
  const ids = seed();
  await mirrorDiary(source, target, ids, LATER());
  // Missing (B2 lists a hidden file as absent too), same size but other
  // bytes, and another size.
  b2.objects.delete('dst/backups/diary-2026-12-01.json');
  place(b2, 'dst', 'diary/photos/AAAAAAAAAAAAAAAA', bytesOf(99, 500));
  place(b2, 'dst', 'diary/photos/BBBBBBBBBBBBBBBB', bytesOf(4, 10));
  b2.puts.length = 0;
  const result = await mirrorDiary(source, target, ids, LATER());
  assert.equal(result.copied, 3);
  assert.equal(result.bytes, 40 + 500 + 900);
  assert.equal(result.pending, 0);
  assert.deepEqual(b2.puts.map((p) => p.Key).sort(), [
    'backups/diary-2026-12-01.json',
    'diary/photos/AAAAAAAAAAAAAAAA',
    'diary/photos/BBBBBBBBBBBBBBBB',
  ]);
  for (const key of WANTED) assert.ok(sameIn(key), key);
});

/** Rewrites the ETags `store` lists, by key. */
function relabel(store: FakeR2, etag: (key: string, listed: string) => string) {
  const real = store.send.bind(store);
  mock.method(store, 'send', async (cmd: unknown) => {
    const out = (await real(cmd)) as {
      Contents?: { Key: string; ETag: string; Size: number }[];
    };
    if (cmd instanceof ListObjectsV2Command) {
      for (const item of out.Contents ?? []) item.ETag = etag(item.Key, item.ETag);
    }
    return out;
  });
}

test('ETags compare unquoted and lowercased; a copy whose ETag is not a plain MD5 is copied again', async () => {
  const ids = seed();
  await mirrorDiary(source, target, ids, LATER());
  // B2 answers in capitals, and with a multipart-style ETag for one file of
  // the same size: R2's MD5 cannot be checked against it, so it is copied.
  relabel(b2, (key, listed) =>
    key.endsWith('AAAAAAAAAAAAAAAA')
      ? '"0123456789abcdef0123456789abcdef-1"'
      : listed.toUpperCase()
  );
  b2.puts.length = 0;
  const result = await mirrorDiary(source, target, ids, LATER());
  assert.equal(result.copied, 1);
  assert.equal(result.pending, 0);
  assert.deepEqual(
    b2.puts.map((p) => p.Key),
    ['diary/photos/AAAAAAAAAAAAAAAA']
  );
});

test('a source ETag that is not a plain MD5 falls back to the size', async () => {
  const ids = seed();
  await mirrorDiary(source, target, ids, LATER());
  // Same size, other bytes in the copy; R2 lists a multipart-style ETag.
  place(b2, 'dst', 'diary/photos/AAAAAAAAAAAAAAAA', bytesOf(99, 500));
  relabel(r2, (key, listed) =>
    key.endsWith('AAAAAAAAAAAAAAAA') ? '"0123456789abcdef0123456789abcdef-2"' : listed
  );
  b2.puts.length = 0;
  const result = await mirrorDiary(source, target, ids, LATER());
  assert.equal(result.copied, 0);
  assert.equal(result.pending, 0);
});

test('an export in the copy dated after the newest in R2 is a failure and is left alone', async () => {
  const ids = seed();
  await mirrorDiary(source, target, ids, LATER());
  // Planted with a leaked write key: two nights after R2's newest export.
  // One older than the newest is only a pruned export kept by the copy.
  place(b2, 'dst', 'backups/diary-2026-12-03.json', bytesOf(60));
  place(b2, 'dst', 'backups/diary-2099-01-01.json', bytesOf(61));
  place(b2, 'dst', 'backups/diary-2026-11-01.json', bytesOf(62));
  // One file to copy as well, which still goes.
  b2.objects.delete('dst/diary/photos/BBBBBBBBBBBBBBBB');
  const sent: string[] = [];
  const real = b2.send.bind(b2);
  mock.method(b2, 'send', async (cmd: unknown) => {
    sent.push(
      `${(cmd as object).constructor.name} ${String((cmd as PutObjectCommand).input.Key ?? '')}`
    );
    return real(cmd);
  });
  b2.puts.length = 0;
  const result = await mirrorDiary(source, target, ids, LATER());
  assert.deepEqual(result, {
    files: 4,
    copied: 1,
    bytes: 900,
    pending: 0,
    failed: 2,
    error: 'UnexpectedExport',
  });
  assert.deepEqual(
    b2.puts.map((p) => p.Key),
    ['diary/photos/BBBBBBBBBBBBBBBB']
  );
  assert.ok(!sent.some((s) => /diary-2099|diary-2026-12-03/.test(s)), sent.join('\n'));
  assert.deepEqual(b2.objects.get('dst/backups/diary-2099-01-01.json'), bytesOf(61));
});

test('the deadline is checked before every object, not once per call', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const ids = seed();
  const real = b2.send.bind(b2);
  // Each upload takes 15 s of the 40 s a call copies for.
  t.mock.method(b2, 'send', async (cmd: unknown) => {
    const out = await real(cmd);
    if (cmd instanceof PutObjectCommand) t.mock.timers.tick(15_000);
    return out;
  });
  const first = await mirrorDiary(source, target, ids, Date.now() + 40_000);
  assert.deepEqual(first, {
    files: 4,
    copied: 3,
    bytes: 40 + 40 + 500,
    pending: 1,
    failed: 0,
    error: null,
  });
  const second = await mirrorDiary(source, target, ids, Date.now() + 40_000);
  assert.deepEqual(second, {
    files: 4,
    copied: 1,
    bytes: 900,
    pending: 0,
    failed: 0,
    error: null,
  });
  for (const key of WANTED) assert.ok(sameIn(key), key);
});

test('three objects copy at once, never more', async (t) => {
  const ids = seed();
  for (let i = 0; i < 6; i++) {
    const id = `E${i}`.padEnd(16, 'E');
    place(r2, 'src', `diary/photos/${id}`, bytesOf(10 + i));
    ids.push(id);
  }
  const real = b2.send.bind(b2);
  let inFlight = 0;
  let most = 0;
  t.mock.method(b2, 'send', async (cmd: unknown) => {
    if (!(cmd instanceof PutObjectCommand)) return real(cmd);
    inFlight += 1;
    most = Math.max(most, inFlight);
    await nextTurn();
    inFlight -= 1;
    return real(cmd);
  });
  const result = await mirrorDiary(source, target, ids, LATER());
  assert.equal(result.copied, 10);
  assert.equal(result.pending, 0);
  assert.equal(most, 3);
});

test('a deadline already passed copies nothing and reports every file pending', async () => {
  const ids = seed();
  const result = await mirrorDiary(source, target, ids, Date.now() - 1);
  assert.deepEqual(result, {
    files: 4,
    copied: 0,
    bytes: 0,
    pending: 4,
    failed: 0,
    error: null,
  });
  assert.equal(b2.puts.length, 0);
});

test('one failing read is counted with its error name while the rest copy', async () => {
  const ids = seed();
  r2.getsFail.add('src/diary/photos/AAAAAAAAAAAAAAAA');
  const result = await mirrorDiary(source, target, ids, LATER());
  assert.deepEqual(result, {
    files: 4,
    copied: 3,
    bytes: 40 + 40 + 900,
    pending: 0,
    failed: 1,
    error: 'InternalError',
  });
  assert.equal(b2.objects.has('dst/diary/photos/AAAAAAAAAAAAAAAA'), false);
});

test('a refused upload is counted and the loop goes on', async () => {
  const ids = seed();
  b2.putsFail = true;
  const result = await mirrorDiary(source, target, ids, LATER());
  assert.deepEqual(result, {
    files: 4,
    copied: 0,
    bytes: 0,
    pending: 0,
    failed: 4,
    error: 'ServiceUnavailable',
  });
});

test('an error name outside the safe pattern is reported as unknown', async () => {
  const ids = seed();
  const real = r2.send.bind(r2);
  mock.method(r2, 'send', async (cmd: unknown) => {
    if (cmd instanceof GetObjectCommand) {
      const err = new Error('secret body text');
      err.name = 'Bad name: secret body text';
      throw err;
    }
    return real(cmd);
  });
  const result = await mirrorDiary(source, target, ids, LATER());
  assert.equal(result.failed, 4);
  assert.equal(result.error, 'unknown');
});

test('bytes that do not match the source MD5 are not uploaded', async () => {
  const ids = seed();
  const real = r2.send.bind(r2);
  mock.method(r2, 'send', async (cmd: unknown) => {
    const out = await real(cmd);
    if (cmd instanceof GetObjectCommand && cmd.input.Key?.endsWith('BBBBBBBBBBBBBBBB')) {
      const corrupt = bytesOf(42, 900);
      return { ...(out as object), Body: { transformToByteArray: async () => corrupt } };
    }
    return out;
  });
  const result = await mirrorDiary(source, target, ids, LATER());
  assert.equal(result.copied, 3);
  assert.equal(result.failed, 1);
  assert.equal(result.error, 'SourceChecksum');
  assert.equal(b2.objects.has('dst/diary/photos/BBBBBBBBBBBBBBBB'), false);
});

test('a listing error throws', async () => {
  const ids = seed();
  const real = b2.send.bind(b2);
  mock.method(b2, 'send', async (cmd: unknown) => {
    if (cmd instanceof ListObjectsV2Command) throw new Error('b2 down');
    return real(cmd);
  });
  await assert.rejects(mirrorDiary(source, target, ids, LATER()), /b2 down/);
  assert.equal(b2.puts.length, 0);
});

test('more than 1000 keys on each side are all listed', async () => {
  const ids: string[] = [];
  for (let i = 0; i < 1100; i++) {
    const id = `F${String(i).padStart(15, '0')}`;
    ids.push(id);
    const body = bytesOf(i, 8);
    place(r2, 'src', `diary/photos/${id}`, body);
    // The first 1050 are already in the copy.
    if (i < 1050) place(b2, 'dst', `diary/photos/${id}`, body);
  }
  const result = await mirrorDiary(source, target, ids, LATER());
  assert.equal(result.files, 1100);
  assert.equal(result.copied, 50);
  assert.equal(result.pending, 0);
  assert.deepEqual(
    b2.puts.map((p) => p.Key),
    ids.slice(1050).map((id) => `diary/photos/${id}`)
  );
});

test('the target only ever receives listings and uploads, never a delete', async () => {
  const ids = seed();
  // Something extra in the copy, and a copy that differs: neither is removed.
  place(b2, 'dst', 'diary/photos/EEEEEEEEEEEEEEEE', bytesOf(8));
  place(b2, 'dst', 'diary/photos/AAAAAAAAAAAAAAAA', bytesOf(99, 3));
  const sent: string[] = [];
  const real = b2.send.bind(b2);
  mock.method(b2, 'send', async (cmd: unknown) => {
    sent.push((cmd as object).constructor.name);
    return real(cmd);
  });
  await mirrorDiary(source, target, ids, LATER());
  assert.deepEqual(new Set(sent), new Set(['ListObjectsV2Command', 'PutObjectCommand']));
  assert.ok(sent.includes(PutObjectCommand.name));
  assert.deepEqual(b2.deletes, []);
  assert.deepEqual(r2.deletes, []);
  assert.ok(b2.objects.has('dst/diary/photos/EEEEEEEEEEEEEEEE'));
});

const MIRROR_ENV = {
  DIARY_MIRROR_ENDPOINT: 'https://s3.us-east-005.backblazeb2.com',
  DIARY_MIRROR_REGION: 'us-east-005',
  DIARY_MIRROR_BUCKET: 'diary-mirror-test',
  DIARY_MIRROR_KEY_ID: 'key-id',
  DIARY_MIRROR_APPLICATION_KEY: 'application-key',
};

test('the mirror config is null unless all five variables are set', (t) => {
  t.after(() => {
    for (const name of Object.keys(MIRROR_ENV)) delete process.env[name];
  });
  Object.assign(process.env, MIRROR_ENV);
  assert.deepEqual(diaryMirrorEnv(), {
    endpoint: MIRROR_ENV.DIARY_MIRROR_ENDPOINT,
    region: MIRROR_ENV.DIARY_MIRROR_REGION,
    bucket: MIRROR_ENV.DIARY_MIRROR_BUCKET,
    accessKeyId: MIRROR_ENV.DIARY_MIRROR_KEY_ID,
    secretAccessKey: MIRROR_ENV.DIARY_MIRROR_APPLICATION_KEY,
  });
  for (const name of Object.keys(MIRROR_ENV)) {
    Object.assign(process.env, MIRROR_ENV);
    delete process.env[name];
    assert.equal(diaryMirrorEnv(), null, name);
    process.env[name] = '';
    assert.equal(diaryMirrorEnv(), null, `${name} empty`);
  }
});
