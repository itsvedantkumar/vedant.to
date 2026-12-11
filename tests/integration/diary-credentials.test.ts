/**
 * The diary passkey scripts (lib/diary/credentials.ts) against a real
 * redis-server, over the same contracts tests/helpers/fake-diary-credentials.ts
 * emulates for the route tests.
 */
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type * as Credentials from '@/lib/diary/credentials';
import type { DiaryCredentialRecord } from '@/lib/diary/credentials';
import {
  redisMissing,
  startLocalUpstash,
  type Connection,
  type LocalUpstash,
} from '@/tests/helpers/upstash-bridge';

const record = (id: string, counter = 0): DiaryCredentialRecord => ({
  id,
  publicKey: `pk${id}`,
  counter,
  transports: [],
  deviceType: 'multiDevice',
  backedUp: true,
  label: id,
  createdAt: 1,
  prf: true,
});

describe(
  'diary passkeys against redis-server',
  {
    skip: redisMissing
      ? 'redis-server is not installed (brew install redis): Redis script tests did not run'
      : false,
  },
  () => {
    let local: LocalUpstash;
    let raw: Connection;
    let creds: typeof Credentials;
    let hash: (id: string) => Promise<string>;

    before(async () => {
      local = await startLocalUpstash();
      ({ raw } = local);
      // Dynamic import: lib/redis.ts builds its client from these at import time.
      process.env.UPSTASH_REDIS_REST_URL = local.url;
      process.env.UPSTASH_REDIS_REST_TOKEN = 'local-test';
      creds = await import('@/lib/diary/credentials');
      ({ credentialHash: hash } = await import('@/lib/diary/crypto.mjs'));
    });

    after(async () => {
      await local?.stop();
    });

    beforeEach(async () => {
      await raw.send(['FLUSHALL']);
    });

    const use = (id: string, counter: number) =>
      raw.send([
        'EVAL',
        creds.USE_CREDENTIAL_LUA,
        '2',
        'diary:creds',
        'diary:cred-state',
        id,
        String(counter),
        '1000',
      ]);

    test('save: never over another, first only into an empty diary, at most the limit', async () => {
      assert.equal(
        await creds.saveDiaryCredential(record('a'), { first: true }),
        'saved'
      );
      assert.equal(
        await creds.saveDiaryCredential(record('b'), { first: true }),
        'not-first'
      );
      assert.equal(
        await creds.saveDiaryCredential({ ...record('a'), label: 'x' }, { first: false }),
        'exists'
      );
      assert.equal((await creds.getDiaryCredential('a'))?.label, 'a');
      for (let i = 1; i < 10; i++) {
        assert.equal(
          await creds.saveDiaryCredential(record(`c${i}`), { first: false }),
          'saved'
        );
      }
      assert.equal(
        await creds.saveDiaryCredential(record('z'), { first: false }),
        'full'
      );
      // The record keeps its shape, empty transports included.
      assert.deepEqual(await creds.getDiaryCredential('a'), {
        ...record('a'),
        lastUsedAt: null,
        suspended: false,
      });
    });

    test('use: the counter must advance (zero on both sides is fine); a regression suspends', async () => {
      await creds.saveDiaryCredential(record('a'), { first: false });
      assert.equal(await use('a', 0), 1);
      assert.equal(await use('a', 0), 1);
      assert.equal((await creds.getDiaryCredential('a'))?.lastUsedAt, 1000);
      await creds.saveDiaryCredential(record('b', 5), { first: false });
      assert.equal(await use('b', 6), 1);
      assert.equal(await use('b', 6), 0);
      assert.equal((await creds.getDiaryCredential('b'))?.suspended, true);
      assert.equal(await use('b', 7), -3);
      assert.equal(await use('nobody', 1), -2);
    });

    test('remove: takes its state and wrap; never the last linked; unknown is missing', async () => {
      await creds.saveDiaryCredential(record('a'), { first: false });
      await creds.saveDiaryCredential(record('b'), { first: false });
      await raw.send(['HSET', 'diary:keys', await hash('a'), '{"w":1}']);
      assert.equal(await creds.removeDiaryCredential('a'), 'last');
      assert.equal(await creds.removeDiaryCredential('b'), 'removed');
      assert.equal(await raw.send(['HEXISTS', 'diary:cred-state', 'c:b']), 0);
      await raw.send(['HSET', 'diary:keys', await hash('c'), '{"w":2}']);
      assert.equal(await creds.removeDiaryCredential('a'), 'removed');
      assert.equal(await raw.send(['HEXISTS', 'diary:keys', await hash('a')]), 0);
      assert.equal(await raw.send(['HEXISTS', 'diary:creds', 'a']), 0);
      assert.equal(await creds.removeDiaryCredential('a'), 'missing');
      assert.equal(await creds.hasDiaryCredentials(), false);
    });

    test('a setup code works until it is burned, once', async () => {
      const code = creds.newSetupCode();
      await creds.putSetupCode(code);
      const ttl = await raw.send(['TTL', `diary:setup:${creds.setupCodeHash(code)}`]);
      assert.ok(typeof ttl === 'number' && ttl > 590 && ttl <= 600, String(ttl));
      assert.equal(await creds.setupCodeValid(code), true);
      assert.equal(await creds.burnSetupCode(code), true);
      assert.equal(await creds.burnSetupCode(code), false);
      assert.equal(await creds.setupCodeValid(code), false);
    });
  }
);
