/**
 * The WebAuthn store's Redis scripts and transaction, run against a real
 * redis-server. The Lua cannot be faked honestly: what these tests pin is how
 * Redis executes it.
 *
 * The real @upstash/redis client talks HTTP to the Upstash-shaped bridge in
 * tests/helpers/upstash-bridge.ts. The bridge can hold or fail a request,
 * which is how the interleavings and the partial failure below are forced
 * deterministically.
 */
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type * as Store from '@/lib/webauthn/store';
import type { StoredCredential } from '@/lib/webauthn/store';
import {
  redisMissing,
  startLocalUpstash,
  type Bridge,
  type Connection,
  type LocalUpstash,
} from '@/tests/helpers/upstash-bridge';

/** A script run on `key` first: EVAL script numkeys key …. */
const isEval = (c: string[], key: string) =>
  c[0].toLowerCase() === 'eval' && c[3] === key;

const credential = (id: string): StoredCredential => ({
  id,
  publicKey: `pk-${id}`,
  counter: 0,
  transports: [],
  deviceType: 'singleDevice',
  backedUp: false,
  label: id,
  createdAt: 1,
  lastUsedAt: null,
});

describe(
  'WebAuthn store against redis-server',
  {
    skip: redisMissing
      ? 'redis-server is not installed (brew install redis): Redis script tests did not run'
      : false,
  },
  () => {
    let local: LocalUpstash;
    let raw: Connection;
    let bridge: Bridge;
    let store: typeof Store;

    before(async () => {
      local = await startLocalUpstash();
      ({ raw, bridge } = local);
      // Dynamic import: lib/redis.ts builds its client from these variables at
      // import time, and the bridge's port is only known now.
      process.env.UPSTASH_REDIS_REST_URL = local.url;
      process.env.UPSTASH_REDIS_REST_TOKEN = 'local-test';
      store = await import('@/lib/webauthn/store');
    });

    after(async () => {
      await local?.stop();
    });

    beforeEach(async () => {
      bridge.state.gate = null;
      await raw.send(['FLUSHALL']);
    });

    const keysOf = (id: string) => [
      `ks:wa:cred:${id}`,
      `ks:wa:ctr:${id}`,
      `ks:wa:susp:${id}`,
    ];

    describe('removeCredential', () => {
      test('an id not in the set is missing, and nothing changes', async () => {
        await store.saveCredential(credential('a'), null);
        assert.equal(await store.removeCredential('z', true), 'missing');
        assert.equal(await store.countCredentials(), 1);
      });

      test('the last credential is refused without allowLast, and kept whole', async () => {
        await store.saveCredential(credential('a'), null);
        assert.equal(await store.removeCredential('a', false), 'last');
        assert.equal(await store.countCredentials(), 1);
        assert.equal((await store.getCredential('a'))?.publicKey, 'pk-a');
      });

      test('the last credential goes with allowLast, with every key it owns', async () => {
        await store.saveCredential(credential('a'), null);
        await store.suspendCredential('a');
        assert.equal(await store.removeCredential('a', true), 'removed');
        assert.equal(await store.countCredentials(), 0);
        assert.equal(await raw.send(['EXISTS', ...keysOf('a')]), 0);
      });

      test('one of several goes without allowLast; the others stay', async () => {
        await store.saveCredential(credential('a'), null);
        await store.saveCredential(credential('b'), null);
        await store.suspendCredential('a');
        assert.equal(await store.removeCredential('a', false), 'removed');
        assert.deepEqual(await raw.send(['SMEMBERS', 'ks:wa:creds']), ['b']);
        assert.equal(await raw.send(['EXISTS', ...keysOf('a')]), 0);
        assert.equal((await store.getCredential('b'))?.publicKey, 'pk-b');
      });

      test('a refused removal never empties the set, even for a moment', async () => {
        // Enrollment treats an empty set as "no passkeys yet" and opens the
        // bootstrap path, so a reader must never see 0 while the last
        // credential is merely being refused.
        await store.saveCredential(credential('a'), null);
        const removals: Promise<string>[] = [];
        const reads: Promise<number>[] = [];
        for (let i = 0; i < 200; i++) {
          if (i % 8 === 0) removals.push(store.removeCredential('a', false));
          reads.push(store.countCredentials());
          if (i % 20 === 19) await new Promise((r) => setImmediate(r));
        }
        const counts = await Promise.all(reads);
        assert.equal(counts.filter((n) => n === 0).length, 0, 'a read saw an empty set');
        assert.deepEqual(new Set(await Promise.all(removals)), new Set(['last']));
        assert.equal(await store.countCredentials(), 1);
      });

      test('a removal bumps the session epoch in the same script; a refusal does not', async () => {
        // Removing a passkey revokes every session. Done inside the script, a
        // removal can never land without its revocation.
        await store.saveCredential(credential('a'), null);
        assert.equal(await store.getSessionEpoch(), 0);
        assert.equal(await store.removeCredential('z', false), 'missing');
        assert.equal(await store.removeCredential('a', false), 'last');
        assert.equal(await store.getSessionEpoch(), 0);

        await store.saveCredential(credential('b'), null);
        assert.equal(await store.removeCredential('a', false), 'removed');
        assert.equal(await store.getSessionEpoch(), 1);
        assert.equal(await store.removeCredential('b', true), 'removed');
        assert.equal(await store.getSessionEpoch(), 2);
      });
    });

    test('revokeSessions bumps the epoch getSessionEpoch reads, starting from 0', async () => {
      assert.equal(await store.getSessionEpoch(), 0);
      await store.revokeSessions();
      await store.revokeSessions();
      assert.equal(await store.getSessionEpoch(), 2);
    });

    describe('bumpCounter', () => {
      test('the script follows counterAdvances for every row of its table', async () => {
        const rows: [number, number][] = [
          [5, 6],
          [0, 1],
          [41, 9000],
          [6, 5],
          [9000, 1],
          [5, 5],
          [0, 0],
          [7, 0],
        ];
        for (const [current, next] of rows) {
          await raw.send(['SET', 'ks:wa:ctr:t', String(current)]);
          const want = store.counterAdvances(current, next) ? 'ok' : 'regressed';
          assert.equal(
            await store.bumpCounter('t', next, 0),
            want,
            `${current} -> ${next}`
          );
        }
      });

      test('a replay at the same counter is refused', async () => {
        assert.equal(await store.bumpCounter('a', 1, 0), 'ok');
        assert.equal(await store.bumpCounter('a', 2, 0), 'ok');
        assert.equal(await store.bumpCounter('a', 2, 0), 'regressed');
      });

      test('an absent counter key starts from the seed', async () => {
        assert.equal(await store.bumpCounter('a', 3, 5), 'regressed');
        assert.equal(await store.bumpCounter('b', 6, 5), 'ok');
      });

      test('of 25 concurrent assertions at the same counter, one wins', async () => {
        await store.bumpCounter('a', 5, 0);
        const results = await Promise.all(
          Array.from({ length: 25 }, () => store.bumpCounter('a', 6, 0))
        );
        assert.equal(results.filter((r) => r === 'ok').length, 1);
        assert.equal(results.filter((r) => r === 'regressed').length, 24);
      });
    });

    test('a suspension survives a metadata write that read the record before it', async () => {
      // The verify route's success path reads the credential, then writes
      // lastUsedAt; a concurrent clone check can suspend in between.
      await store.saveCredential(credential('a'), null);
      const held = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      bridge.state.gate = async (commands) => {
        if (!commands.some((c) => isEval(c, 'ks:wa:cred:a'))) return;
        bridge.state.gate = null;
        held.resolve();
        await released.promise;
      };

      const metadataWrite = store.updateCredential('a', { lastUsedAt: 42 });
      await held.promise;
      await store.suspendCredential('a');
      released.resolve();
      await metadataWrite;

      const cred = await store.getCredential('a');
      assert.equal(cred?.lastUsedAt, 42);
      assert.equal(cred?.suspended, true);
    });

    test('a metadata write that read a passkey before its removal writes nothing', async () => {
      await store.saveCredential(credential('a'), null);
      await store.saveCredential(credential('b'), null);
      const held = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      bridge.state.gate = async (commands) => {
        if (!commands.some((c) => isEval(c, 'ks:wa:cred:a'))) return;
        bridge.state.gate = null;
        held.resolve();
        await released.promise;
      };

      const metadataWrite = store.updateCredential('a', { lastUsedAt: 42 });
      await held.promise;
      assert.equal(await store.removeCredential('a', false), 'removed');
      released.resolve();

      assert.equal(await metadataWrite, false);
      assert.equal(await raw.send(['EXISTS', ...keysOf('a')]), 0);
    });

    test('a metadata write keeps the shape of the record', async () => {
      await store.saveCredential(credential('a'), null);
      assert.equal(await store.updateCredential('a', { backedUp: true }), true);
      assert.deepEqual(await store.getCredential('a'), {
        ...credential('a'),
        backedUp: true,
      });
    });

    test('a suspension bumps the session epoch', async () => {
      await store.saveCredential(credential('a'), null);
      await store.suspendCredential('a');
      assert.equal(await store.getSessionEpoch(), 1);
      assert.equal((await store.getCredential('a'))?.suspended, true);
    });

    describe('saveCredential', () => {
      test('a session’s save needs its own epoch and a passkey already there', async () => {
        // Refused in the script itself, so nothing can land in between.
        assert.equal(await store.saveCredential(credential('a'), 0), 'first');
        assert.equal(await store.saveCredential(credential('a'), null), 'saved');
        assert.equal(await store.saveCredential(credential('b'), 0), 'saved');
        await store.revokeSessions();
        assert.equal(await store.saveCredential(credential('c'), 0), 'revoked');
        assert.equal(await raw.send(['EXISTS', ...keysOf('c')]), 0);
        assert.equal(await store.countCredentials(), 2);
        assert.equal(await store.saveCredential(credential('c'), 1), 'saved');
        // The enroll token is bound to no session.
        assert.equal(await store.saveCredential(credential('d'), null), 'saved');
      });

      test('writes the record, counter and index, and clears an old suspension', async () => {
        await raw.send(['SET', 'ks:wa:susp:a', 'true']);
        await store.saveCredential({ ...credential('a'), counter: 7 }, null);
        assert.equal(await raw.send(['SISMEMBER', 'ks:wa:creds', 'a']), 1);
        assert.equal(await raw.send(['GET', 'ks:wa:ctr:a']), '7');
        assert.equal(await raw.send(['EXISTS', 'ks:wa:susp:a']), 0);
        assert.equal((await store.getCredential('a'))?.suspended, undefined);
      });

      test('a save that fails leaves no record that the index does not list', async () => {
        bridge.state.gate = async (commands) =>
          commands.some((c) => isEval(c, 'ks:wa:cred:a')) ? 'fail' : undefined;
        await assert.rejects(store.saveCredential(credential('a'), null));
        assert.equal(await raw.send(['EXISTS', 'ks:wa:cred:a']), 0);
        assert.equal(await raw.send(['SISMEMBER', 'ks:wa:creds', 'a']), 0);
      });
    });
  }
);
