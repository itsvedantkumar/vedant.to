// scripts/diary-mirror-setup.mjs makes the diary's second copy on Backblaze
// B2: a private bucket that keeps every version, an add-only key for the site
// and a read-only key for the Mac, both held to that bucket. The keys go only
// into a 0600 file outside any checkout, never to the terminal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main, setup } from '../scripts/diary-mirror-setup.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(ROOT, 'scripts', 'diary-mirror-setup.mjs');

const MASTER_ID = 'master-key-id-0001';
const MASTER_KEY = 'master-application-key-secret-0001';
const API = 'https://api005.backblazeb2.com';
const S3 = 'https://s3.us-east-005.backblazeb2.com';
const TOKEN = 'account-auth-token-0001';

type Call = { url: string; method: string; auth: string | null; body: unknown };
type Bucket = {
  accountId: string;
  bucketId: string;
  bucketName: string;
  bucketType: string;
  lifecycleRules: unknown[];
};

/** A stand-in for the B2 Native API v4 calls the script makes. */
function fakeB2(
  opts: {
    buckets?: Bucket[];
    authorize?: Record<string, unknown>;
    fail?: string;
    // Fields that replace those of every b2_create_key answer.
    key?: Record<string, unknown>;
  } = {}
) {
  const calls: Call[] = [];
  const buckets = [...(opts.buckets ?? [])];
  const json = (status: number, value: unknown) =>
    new Response(JSON.stringify(value), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  const fetch = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    const headers = new Headers(init.headers);
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({
      url,
      method: init.method ?? 'GET',
      auth: headers.get('authorization'),
      body,
    });
    const call = url.slice(url.lastIndexOf('/') + 1);
    if (call === opts.fail) {
      return json(400, { status: 400, code: 'bad_request', message: 'refused here' });
    }
    if (url === 'https://api.backblazeb2.com/b2api/v4/b2_authorize_account') {
      const basic = `Basic ${Buffer.from(`${MASTER_ID}:${MASTER_KEY}`).toString('base64')}`;
      if (headers.get('authorization') !== basic) {
        return json(401, { status: 401, code: 'unauthorized', message: 'no' });
      }
      return json(
        200,
        opts.authorize ?? {
          accountId: 'acct-1',
          authorizationToken: TOKEN,
          apiInfo: { storageApi: { apiUrl: API, s3ApiUrl: S3 } },
        }
      );
    }
    if (!url.startsWith(`${API}/b2api/v4/`) || headers.get('authorization') !== TOKEN) {
      return json(401, { status: 401, code: 'bad_auth_token', message: 'no' });
    }
    if (call === 'b2_list_buckets') {
      const { bucketName } = body as { bucketName?: string };
      return json(200, { buckets: buckets.filter((b) => b.bucketName === bucketName) });
    }
    if (call === 'b2_create_bucket') {
      const { bucketName, bucketType } = body as {
        bucketName: string;
        bucketType: string;
      };
      const bucket = {
        accountId: 'acct-1',
        bucketId: `id-of-${bucketName}`,
        bucketName,
        bucketType,
        lifecycleRules: [],
      };
      buckets.push(bucket);
      return json(200, bucket);
    }
    if (call === 'b2_create_key') {
      const { keyName, capabilities, bucketIds } = body as {
        keyName: string;
        capabilities: string[];
        bucketIds: string[];
      };
      return json(200, {
        accountId: 'acct-1',
        keyName,
        capabilities,
        bucketIds,
        applicationKeyId: `005kid${keyName.replace(/-/g, '')}`,
        applicationKey: `K005secret${keyName.replace(/-/g, '')}`,
        namePrefix: null,
        options: ['s3'],
        ...opts.key,
      });
    }
    return json(404, { status: 404, code: 'not_found', message: 'no such call' });
  };
  return { fetch: fetch as typeof globalThis.fetch, calls, buckets };
}

const named = (calls: Call[], name: string) => calls.filter((c) => c.url.endsWith(name));
const keyCalls = (calls: Call[]) =>
  named(calls, 'b2_create_key').map(
    (c) => c.body as { keyName: string; capabilities: string[]; bucketIds: string[] }
  );

/** Sets the master key variables for one test, as `secrets run` would. */
function masterEnv(t: { after: (fn: () => void) => void }): void {
  process.env.B2_MASTER_KEY_ID = MASTER_ID;
  process.env.B2_MASTER_APPLICATION_KEY = MASTER_KEY;
  t.after(() => {
    delete process.env.B2_MASTER_KEY_ID;
    delete process.env.B2_MASTER_APPLICATION_KEY;
  });
}

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'diary-mirror-setup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('setup makes a private bucket that keeps every version', async () => {
  const b2 = fakeB2();
  const result = await setup({
    fetch: b2.fetch,
    keyId: MASTER_ID,
    key: MASTER_KEY,
    bucketName: 'diary-mirror-test01',
  });
  const [create] = named(b2.calls, 'b2_create_bucket');
  assert.equal(create?.method, 'POST');
  assert.equal(create?.auth, TOKEN);
  assert.deepEqual(create?.body, {
    accountId: 'acct-1',
    bucketName: 'diary-mirror-test01',
    bucketType: 'allPrivate',
  });
  assert.equal(result.bucket, 'diary-mirror-test01');
  assert.equal(result.created, true);
  assert.equal(result.endpoint, S3);
  assert.equal(result.region, 'us-east-005');
});

test('the write key can add but not read or delete, the read key can read but not write or delete, both held to the bucket', async () => {
  const b2 = fakeB2();
  const result = await setup({
    fetch: b2.fetch,
    keyId: MASTER_ID,
    key: MASTER_KEY,
    bucketName: 'diary-mirror-test01',
  });
  const keys = keyCalls(b2.calls);
  assert.equal(keys.length, 2);
  const write = keys.find((k) => k.keyName === 'diary-mirror-write');
  const read = keys.find((k) => k.keyName === 'diary-mirror-read');
  assert.ok(write && read);
  assert.ok(write.capabilities.includes('writeFiles'));
  assert.ok(write.capabilities.includes('listFiles'));
  assert.ok(!write.capabilities.includes('readFiles'));
  assert.ok(!write.capabilities.includes('deleteFiles'));
  assert.ok(read.capabilities.includes('readFiles'));
  assert.ok(!read.capabilities.includes('writeFiles'));
  assert.ok(!read.capabilities.includes('deleteFiles'));
  assert.deepEqual(write.capabilities, [
    'listAllBucketNames',
    'listBuckets',
    'listFiles',
    'writeFiles',
  ]);
  assert.deepEqual(read.capabilities, [
    'listAllBucketNames',
    'listBuckets',
    'listFiles',
    'readFiles',
  ]);
  for (const key of [write, read]) {
    assert.deepEqual(key.bucketIds, ['id-of-diary-mirror-test01']);
  }
  assert.equal(result.write.applicationKeyId, '005kiddiarymirrorwrite');
  assert.equal(result.read.applicationKey, 'K005secretdiarymirrorread');
});

test('an existing private bucket of that name is reused, not created again', async () => {
  const b2 = fakeB2({
    buckets: [
      {
        accountId: 'acct-1',
        bucketId: 'existing-id',
        bucketName: 'diary-mirror-test01',
        bucketType: 'allPrivate',
        lifecycleRules: [],
      },
    ],
  });
  const result = await setup({
    fetch: b2.fetch,
    keyId: MASTER_ID,
    key: MASTER_KEY,
    bucketName: 'diary-mirror-test01',
  });
  assert.equal(named(b2.calls, 'b2_create_bucket').length, 0);
  assert.deepEqual(named(b2.calls, 'b2_list_buckets')[0]?.body, {
    accountId: 'acct-1',
    bucketName: 'diary-mirror-test01',
  });
  assert.equal(result.created, false);
  for (const key of keyCalls(b2.calls)) assert.deepEqual(key.bucketIds, ['existing-id']);
});

test('an existing bucket that is public or drops old versions is refused, and no key is made', async () => {
  for (const change of [
    { bucketType: 'allPublic' },
    { lifecycleRules: [{ fileNamePrefix: '', daysFromHidingToDeleting: 1 }] },
  ]) {
    const b2 = fakeB2({
      buckets: [
        {
          accountId: 'acct-1',
          bucketId: 'existing-id',
          bucketName: 'diary-mirror-test01',
          bucketType: 'allPrivate',
          lifecycleRules: [],
          ...change,
        },
      ],
    });
    await assert.rejects(
      setup({
        fetch: b2.fetch,
        keyId: MASTER_ID,
        key: MASTER_KEY,
        bucketName: 'diary-mirror-test01',
      }),
      /is not private with every version kept/
    );
    assert.equal(keyCalls(b2.calls).length, 0);
  }
});

test('an authorize response without the S3 endpoint stops before anything is made', async () => {
  const b2 = fakeB2({
    authorize: {
      accountId: 'acct-1',
      authorizationToken: TOKEN,
      apiInfo: { storageApi: { apiUrl: API } },
    },
  });
  await assert.rejects(
    setup({
      fetch: b2.fetch,
      keyId: MASTER_ID,
      key: MASTER_KEY,
      bucketName: 'diary-mirror-test01',
    }),
    /^Error: unexpected b2_authorize_account response$/
  );
  assert.equal(b2.calls.length, 1);
});

test('a refused call names only its B2 error code', async () => {
  const b2 = fakeB2({ fail: 'b2_create_key' });
  await assert.rejects(
    setup({
      fetch: b2.fetch,
      keyId: MASTER_ID,
      key: MASTER_KEY,
      bucketName: 'diary-mirror-test01',
    }),
    (err: Error) => err.message === 'b2_create_key failed: HTTP 400 bad_request'
  );
});

test('a key B2 does not hold to this bucket alone is refused', async () => {
  for (const bucketIds of [
    ['other-bucket-id'],
    ['id-of-diary-mirror-test01', 'other-bucket-id'],
    [],
    null,
  ]) {
    const b2 = fakeB2({ key: { bucketIds } });
    await assert.rejects(
      setup({
        fetch: b2.fetch,
        keyId: MASTER_ID,
        key: MASTER_KEY,
        bucketName: 'diary-mirror-test01',
      }),
      /^Error: unexpected b2_create_key response$/,
      JSON.stringify(bucketIds)
    );
  }
});

test('a key id or key that could break its dotenv line is refused', async () => {
  for (const key of [
    { applicationKey: 'K005secret\nDIARY_MIRROR_BUCKET=evil' },
    { applicationKey: 'K005 secret' },
    { applicationKey: '' },
    { applicationKeyId: '005kid"quoted"' },
    { applicationKeyId: 'a'.repeat(257) },
    { applicationKeyId: 42 },
  ]) {
    const b2 = fakeB2({ key });
    await assert.rejects(
      setup({
        fetch: b2.fetch,
        keyId: MASTER_ID,
        key: MASTER_KEY,
        bucketName: 'diary-mirror-test01',
      }),
      /^Error: unexpected b2_create_key response$/,
      JSON.stringify(key)
    );
  }
});

test('an out path that cannot be created stops before any B2 call', async (t) => {
  const b2 = fakeB2();
  const out = join(tempDir(t), 'missing-dir', 'mirror.env');
  masterEnv(t);
  const errors: string[] = [];
  t.mock.method(console, 'error', (line: string) => void errors.push(String(line)));
  t.mock.method(console, 'log', () => {});
  assert.equal(await main(['diary-mirror-test01', out], b2.fetch), 1);
  assert.equal(b2.calls.length, 0);
  assert.equal(existsSync(out), false);
  assert.match(errors.join('\n'), /cannot write .*mirror\.env \(ENOENT\)/);
});

test('a failed B2 call leaves no out file behind', async (t) => {
  masterEnv(t);
  const errors: string[] = [];
  t.mock.method(console, 'error', (line: string) => void errors.push(String(line)));
  t.mock.method(console, 'log', () => {});
  for (const fail of ['b2_authorize_account', 'b2_create_bucket', 'b2_create_key']) {
    const b2 = fakeB2({ fail });
    const out = join(tempDir(t), 'mirror.env');
    assert.equal(await main(['diary-mirror-test01', out], b2.fetch), 1, fail);
    assert.ok(b2.calls.length > 0, fail);
    assert.equal(existsSync(out), false, fail);
    assert.match(errors.join('\n'), new RegExp(`cannot set up: ${fail} failed`));
  }
});

test('the CLI writes the keys to a new 0600 file and prints none of them', async (t) => {
  const b2 = fakeB2();
  const out = join(tempDir(t), 'mirror.env');
  masterEnv(t);
  const printed: string[] = [];
  t.mock.method(console, 'log', (line: string) => void printed.push(String(line)));
  t.mock.method(console, 'error', (line: string) => void printed.push(String(line)));

  const code = await main(['diary-mirror-test01', out], b2.fetch);
  assert.equal(code, 0);
  assert.equal(statSync(out).mode & 0o777, 0o600);
  assert.deepEqual(readFileSync(out, 'utf8').split('\n'), [
    `ENDPOINT=${S3}`,
    'REGION=us-east-005',
    'BUCKET=diary-mirror-test01',
    'WRITE_KEY_ID=005kiddiarymirrorwrite',
    'WRITE_APPLICATION_KEY=K005secretdiarymirrorwrite',
    'READ_KEY_ID=005kiddiarymirrorread',
    'READ_APPLICATION_KEY=K005secretdiarymirrorread',
    '',
  ]);
  const stdout = printed.join('\n');
  for (const secret of [
    MASTER_ID,
    MASTER_KEY,
    TOKEN,
    '005kiddiarymirrorwrite',
    'K005secretdiarymirrorwrite',
    '005kiddiarymirrorread',
    'K005secretdiarymirrorread',
  ]) {
    assert.ok(!stdout.includes(secret), `stdout holds ${secret}`);
  }
  for (const shown of [
    'diary-mirror-test01',
    S3,
    'us-east-005',
    'diary-mirror-write',
    'diary-mirror-read',
  ]) {
    assert.ok(stdout.includes(shown), `stdout lacks ${shown}`);
  }
});

test('the CLI refuses a relative, existing or in-checkout out path before calling B2', async (t) => {
  const b2 = fakeB2();
  const dir = tempDir(t);
  const existing = join(dir, 'taken.env');
  writeFileSync(existing, 'keep me');
  masterEnv(t);
  const errors: string[] = [];
  t.mock.method(console, 'error', (line: string) => void errors.push(String(line)));
  t.mock.method(console, 'log', () => {});

  assert.equal(await main(['diary-mirror-test01', 'mirror.env'], b2.fetch), 2);
  assert.equal(await main(['diary-mirror-test01', existing], b2.fetch), 2);
  assert.equal(readFileSync(existing, 'utf8'), 'keep me');
  const inRepo = join(ROOT, 'tmp-mirror-setup-test.env');
  assert.equal(await main(['diary-mirror-test01', inRepo], b2.fetch), 2);
  assert.equal(existsSync(inRepo), false);
  assert.equal(b2.calls.length, 0);
  assert.match(errors.join('\n'), /absolute/);
  assert.match(errors.join('\n'), /exists/);
  assert.match(errors.join('\n'), /git checkout/);
});

test('the CLI stops on bad usage and on missing master keys', (t) => {
  const dir = tempDir(t);
  // The child sees only PATH, as under `secrets run` with nothing mapped. The
  // cast is for Next's ProcessEnv typing, which makes NODE_ENV required.
  const env: Record<string, string> = { PATH: process.env.PATH ?? '' };
  const run = (args: string[]) =>
    spawnSync(process.execPath, [SCRIPT, ...args], {
      cwd: tmpdir(),
      env: env as NodeJS.ProcessEnv,
      encoding: 'utf8',
    });
  const usage = run([]);
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /^usage: /);
  assert.equal(run(['bad name!', join(dir, 'a.env')]).status, 2);
  const missing = run(['diary-mirror-test01', join(dir, 'a.env')]);
  assert.equal(missing.status, 1);
  assert.match(
    missing.stderr,
    /B2_MASTER_KEY_ID and B2_MASTER_APPLICATION_KEY must be set/
  );
  assert.equal(existsSync(join(dir, 'a.env')), false);
});
