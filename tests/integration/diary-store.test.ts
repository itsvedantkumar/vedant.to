/**
 * The diary store's Redis scripts, run against a real redis-server through the
 * Upstash-shaped bridge: the first unlock creates the diary exactly once, a
 * passkey's wrap is never replaced, and a save based on a stale revision
 * changes nothing.
 */
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type * as Store from '@/lib/diary/store';
import {
  redisMissing,
  startLocalUpstash,
  type LocalUpstash,
} from '@/tests/helpers/upstash-bridge';

const b64 = (n: number, c = 'A') => c.repeat(n);
const wrap = (c = 'A') => ({ v: 1 as const, iv: b64(16, c), ct: b64(64, c), at: 1 });
const recovery = (c = 'R') => ({
  v: 1 as const,
  kid: b64(16, c),
  epk: b64(87, c),
  iv: b64(16, c),
  ct: b64(64, c),
  at: 1,
});
const sealed = (c: string) => ({ iv: b64(16, c), ct: b64(40, c) });
const CID = 'c'.repeat(43);
const OTHER = 'o'.repeat(43);

describe(
  'diary store against redis-server',
  {
    skip: redisMissing
      ? 'redis-server is not installed (brew install redis): diary script tests did not run'
      : false,
  },
  () => {
    let local: LocalUpstash;
    let store: typeof Store;

    before(async () => {
      local = await startLocalUpstash();
      // Dynamic import: lib/redis.ts reads these at import time.
      process.env.UPSTASH_REDIS_REST_URL = local.url;
      process.env.UPSTASH_REDIS_REST_TOKEN = 'local-test';
      store = await import('@/lib/diary/store');
    });

    after(async () => {
      await local?.stop();
    });

    beforeEach(async () => {
      await local.raw.send(['FLUSHALL']);
    });

    test('init creates the diary once; a second init changes nothing', async () => {
      assert.equal(await store.getRecovery(), null);
      assert.equal(await store.initDiary(CID, wrap('A'), recovery('R')), 'created');
      assert.equal(await store.initDiary(OTHER, wrap('B'), recovery('S')), 'exists');
      assert.deepEqual(await store.getRecovery(), recovery('R'));
      assert.deepEqual(await store.getKeyWrap(CID), wrap('A'));
      assert.equal(await store.getKeyWrap(OTHER), null);
    });

    test('link adds a new passkey, never replaces one, and needs a diary', async () => {
      assert.equal(await store.linkKey(CID, wrap('A')), 'uninitialized');
      assert.equal(await store.getKeyWrap(CID), null);
      await store.initDiary(CID, wrap('A'), recovery());
      assert.equal(await store.linkKey(OTHER, wrap('B')), 'linked');
      assert.equal(await store.linkKey(OTHER, wrap('C')), 'exists');
      assert.equal(await store.linkKey(CID, wrap('D')), 'exists');
      assert.deepEqual(await store.getKeyWrap(OTHER), wrap('B'));
      assert.deepEqual(await store.getKeyWrap(CID), wrap('A'));
    });

    test('a save from a stale revision is refused and stores nothing', async () => {
      const day = '2026-12-11';
      const first = await store.saveEntry(day, 0, sealed('a'), sealed('p'));
      assert.equal(first.ok, true);
      assert.equal(first.ok && first.n, 1);
      const second = await store.saveEntry(day, 1, sealed('b'), sealed('q'));
      assert.equal(second.ok && second.n, 2);

      // Another tab still thinks the page is at revision 1.
      assert.deepEqual(await store.saveEntry(day, 1, sealed('x'), sealed('y')), {
        ok: false,
        current: 2,
      });
      // A brand-new tab thinks the page does not exist yet.
      assert.deepEqual(await store.saveEntry(day, 0, sealed('x'), sealed('y')), {
        ok: false,
        current: 2,
      });
      const entry = await store.getEntry(day);
      assert.equal(entry?.n, 2);
      assert.equal(entry?.ct, sealed('b').ct);
    });

    test('days list newest first; a missing day is null', async () => {
      for (const day of ['2026-12-09', '2026-12-11', '2025-01-01', '2026-12-10']) {
        await store.saveEntry(day, 0, sealed('a'), sealed('p'));
      }
      assert.deepEqual(
        (await store.listIndex()).map((d) => d.day),
        ['2026-12-11', '2026-12-10', '2026-12-09', '2025-01-01']
      );
      assert.equal(await store.getEntry('2026-12-12'), null);
    });

    test('the export holds exactly what was stored, ciphertext only', async () => {
      await store.initDiary(CID, wrap('A'), recovery('R'));
      await store.saveEntry('2026-12-11', 0, sealed('a'), sealed('p'));
      const out = await store.exportAll();
      assert.equal(out.v, 1);
      assert.deepEqual(out.recovery, recovery('R'));
      assert.deepEqual(out.keys, { [CID]: wrap('A') });
      assert.deepEqual(out.body, { '2026-12-11': { v: 1, ...sealed('a') } });
      assert.deepEqual(out.rev, { '2026-12-11': 1 });
      assert.deepEqual(out.index['2026-12-11'].p, sealed('p'));
    });

    test('a malformed stored value is refused, not served', async () => {
      await local.raw.send(['HSET', 'diary:body', '2026-12-11', '{"v":1,"iv":"bad"}']);
      await local.raw.send([
        'HSET',
        'diary:index',
        '2026-12-11',
        '{"n":1,"u":1,"p":{"iv":"AAAAAAAAAAAAAAAA","ct":"A"}}',
      ]);
      await assert.rejects(store.getEntry('2026-12-11'), /malformed/);
    });
  }
);
