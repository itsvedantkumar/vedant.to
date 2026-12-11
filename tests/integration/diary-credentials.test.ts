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

    const use = async (id: string, counter: number) =>
      raw.send([
        'EVAL',
        creds.USE_CREDENTIAL_LUA,
        '3',
        'diary:creds',
        'diary:cred-state',
        'diary:cred-cids',
        id,
        String(counter),
        '1000',
        await hash(id),
      ]);

    const live = async (id: string) =>
      raw.send(['HEXISTS', 'diary:cred-cids', await hash(id)]);

    test('save: never over another, by setup code only before the diary exists, at most the limit', async () => {
      assert.equal(
        await creds.saveDiaryCredential(record('a'), { first: true }),
        'saved'
      );
      // No diary yet: a fresh setup code may add another.
      assert.equal(
        await creds.saveDiaryCredential(record('b'), { first: true }),
        'saved'
      );
      await raw.send(['SET', 'diary:recovery', '{"v":1}']);
      assert.equal(
        await creds.saveDiaryCredential(record('c0'), { first: true }),
        'diary-exists'
      );
      assert.equal(await raw.send(['HEXISTS', 'diary:creds', 'c0']), 0);
      assert.equal(
        await creds.saveDiaryCredential({ ...record('a'), label: 'x' }, { first: false }),
        'exists'
      );
      assert.equal((await creds.getDiaryCredential('a'))?.label, 'a');
      for (let i = 1; i < 9; i++) {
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
      // Its credential hash is current: sessions it opens are honoured.
      assert.equal(await raw.send(['HGET', 'diary:cred-cids', await hash('a')]), 'a');
      assert.equal(await creds.diaryCredentialLive(await hash('a')), true);
      assert.equal(await creds.diaryCredentialLive(await hash('z')), false);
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
      assert.equal(await live('b'), 0);
      assert.equal(await live('a'), 1);
      assert.equal(await use('b', 7), -3);
      assert.equal(await use('nobody', 1), -2);
    });

    test('remove: takes its state, wrap and hash; never the last wrap a live passkey holds', async () => {
      await creds.saveDiaryCredential(record('a'), { first: false });
      await creds.saveDiaryCredential(record('b'), { first: false });
      await raw.send(['HSET', 'diary:keys', await hash('a'), '{"w":1}']);
      // A wrap no passkey owns does not count.
      await raw.send(['HSET', 'diary:keys', 'S'.repeat(43), '{"w":0}']);
      assert.equal(await creds.removeDiaryCredential('a'), 'last');
      assert.equal(await creds.removeDiaryCredential('b'), 'removed');
      assert.equal(await raw.send(['HEXISTS', 'diary:cred-state', 'c:b']), 0);
      assert.equal(await live('b'), 0);

      // Nor does the wrap of a suspended passkey.
      await creds.saveDiaryCredential(record('c'), { first: false });
      await raw.send(['HSET', 'diary:keys', await hash('c'), '{"w":2}']);
      assert.equal(await use('c', 2), 1);
      assert.equal(await use('c', 1), 0);
      assert.equal(await creds.removeDiaryCredential('a'), 'last');

      await creds.saveDiaryCredential(record('d'), { first: false });
      await raw.send(['HSET', 'diary:keys', await hash('d'), '{"w":3}']);
      assert.equal(await creds.removeDiaryCredential('a'), 'removed');
      assert.equal(await raw.send(['HEXISTS', 'diary:keys', await hash('a')]), 0);
      assert.equal(await raw.send(['HEXISTS', 'diary:creds', 'a']), 0);
      assert.equal(await live('a'), 0);
      assert.equal(await creds.removeDiaryCredential('a'), 'missing');
      // A suspended passkey can go, wrap and all: it opens nothing.
      assert.equal(await creds.removeDiaryCredential('c'), 'removed');
      assert.equal(await creds.removeDiaryCredential('d'), 'last');
    });

    test('the list leaves out a malformed record', async () => {
      await creds.saveDiaryCredential(record('a'), { first: false });
      await raw.send(['HSET', 'diary:creds', 'b', 'not json']);
      assert.deepEqual(
        (await creds.listDiaryCredentials()).map((c) => c.id),
        ['a']
      );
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
