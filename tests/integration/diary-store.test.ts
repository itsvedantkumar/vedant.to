/**
 * The diary store's Redis scripts and queries, run against a real
 * redis-server through the Upstash-shaped bridge: the first unlock creates the
 * diary exactly once, a passkey's wrap is never replaced, an entry lives in
 * the entries hash and the timeline together or not at all, and the limits on
 * entries and agent connections hold.
 */
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type * as Store from '@/lib/diary/store';
import { DIARY_AGENTS_MAX } from '@/lib/validation';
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
const id = (c: string) => b64(16, c);
const agent = (label: string, at: number) => ({
  v: 1 as const,
  hash: b64(43, 'h'),
  wrap: wrap('W'),
  label,
  tz: 'Asia/Kolkata',
  at,
});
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

    const ids = (entries: { id: string }[]) => entries.map((e) => e.id);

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

    test('an entry needs a diary, and is never half written', async () => {
      assert.equal(await store.addEntry(id('a'), 1_000, sealed('a')), 'uninitialized');
      assert.equal(
        await local.raw.send(['EXISTS', 'diary:entries', 'diary:timeline']),
        0
      );

      await store.initDiary(CID, wrap(), recovery());
      assert.equal(await store.addEntry(id('a'), 1_000, sealed('a')), 'added');
      assert.equal(await local.raw.send(['ZSCORE', 'diary:timeline', id('a')]), '1000');
      // The same id again changes neither key.
      assert.equal(await store.addEntry(id('a'), 9_000, sealed('b')), 'exists');
      assert.equal(await local.raw.send(['ZSCORE', 'diary:timeline', id('a')]), '1000');
      assert.deepEqual(await store.allEntries(), [
        { id: id('a'), v: 1, ...sealed('a'), a: 1_000 },
      ]);

      // Delete removes it from both, once.
      assert.equal(await store.deleteEntry(id('a')), true);
      assert.equal(await local.raw.send(['HEXISTS', 'diary:entries', id('a')]), 0);
      assert.equal(await local.raw.send(['ZSCORE', 'diary:timeline', id('a')]), null);
      assert.equal(await store.deleteEntry(id('a')), false);
      assert.deepEqual(await store.listTimeline({ limit: 10 }), []);
    });

    test('a full diary refuses the next entry and stores nothing of it', async () => {
      await store.initDiary(CID, wrap(), recovery());
      // The real cap is 100 000; the script takes it as ARGV[4], so 2 here.
      const add = (c: string, a: number) =>
        local.raw.send([
          'EVAL',
          store.ADD_ENTRY_LUA,
          '3',
          'diary:recovery',
          'diary:entries',
          'diary:timeline',
          id(c),
          JSON.stringify({ v: 1, ...sealed(c), a }),
          String(a),
          '2',
        ]);
      assert.equal(await add('a', 1_000), 1);
      assert.equal(await add('b', 2_000), 1);
      assert.equal(await add('c', 3_000), -2);
      assert.equal(await local.raw.send(['HEXISTS', 'diary:entries', id('c')]), 0);
      assert.equal(await local.raw.send(['ZCARD', 'diary:timeline']), 2);
      // Deleting one makes room again.
      await store.deleteEntry(id('a'));
      assert.equal(await add('c', 3_000), 1);
      // With no diary the script refuses before the cap.
      await local.raw.send(['DEL', 'diary:recovery']);
      assert.equal(await add('d', 4_000), -1);
      assert.equal(store.DIARY_ENTRIES_MAX, 100_000);
    });

    test('the timeline is newest first, and `before` is exclusive', async () => {
      await store.initDiary(CID, wrap(), recovery());
      for (const [c, a] of [
        ['c', 3_000],
        ['a', 1_000],
        ['e', 5_000],
        ['b', 2_000],
        ['d', 4_000],
      ] as const) {
        await store.addEntry(id(c), a, sealed(c));
      }
      assert.deepEqual(ids(await store.listTimeline({ limit: 10 })), [
        id('e'),
        id('d'),
        id('c'),
        id('b'),
        id('a'),
      ]);
      assert.deepEqual(ids(await store.listTimeline({ limit: 2 })), [id('e'), id('d')]);
      assert.deepEqual(ids(await store.listTimeline({ before: 4_000, limit: 2 })), [
        id('c'),
        id('b'),
      ]);
      assert.deepEqual(ids(await store.listTimeline({ before: 1_000, limit: 2 })), []);
      const [first] = await store.listTimeline({ limit: 1 });
      assert.deepEqual(first, { id: id('e'), v: 1, ...sealed('e'), a: 5_000 });
    });

    test('entries at the same instant all land, a millisecond apart', async () => {
      await store.initDiary(CID, wrap(), recovery());
      // The script itself refuses a taken instant.
      await store.addEntry(id('a'), 1_000, sealed('a'));
      assert.equal(
        await local.raw.send([
          'EVAL',
          store.ADD_ENTRY_LUA,
          '3',
          'diary:recovery',
          'diary:entries',
          'diary:timeline',
          id('z'),
          JSON.stringify({ v: 1, ...sealed('z'), a: 1_000 }),
          '1000',
          '10',
        ]),
        -3
      );
      assert.equal(await local.raw.send(['HEXISTS', 'diary:entries', id('z')]), 0);

      // addEntry moves the instant forward instead, ciphertext unchanged.
      assert.equal(await store.addEntry(id('b'), 1_000, sealed('b')), 'added');
      assert.equal(await store.addEntry(id('c'), 1_000, sealed('c')), 'added');
      assert.deepEqual(await store.allEntries(), [
        { id: id('a'), v: 1, ...sealed('a'), a: 1_000 },
        { id: id('b'), v: 1, ...sealed('b'), a: 1_001 },
        { id: id('c'), v: 1, ...sealed('c'), a: 1_002 },
      ]);
      assert.equal(await local.raw.send(['ZSCORE', 'diary:timeline', id('b')]), '1001');

      // Paging with `before` = the last entry's instant misses none of them.
      const first = await store.listTimeline({ limit: 2 });
      assert.deepEqual(ids(first), [id('c'), id('b')]);
      assert.deepEqual(ids(await store.listTimeline({ before: first[1].a, limit: 2 })), [
        id('a'),
      ]);

      // An id already stored is still 'exists', whatever instant it asks for.
      assert.equal(await store.addEntry(id('b'), 1_000, sealed('x')), 'exists');
      assert.equal(await local.raw.send(['ZCARD', 'diary:timeline']), 3);
    });

    test('a range is oldest first, includes its start and excludes its end', async () => {
      await store.initDiary(CID, wrap(), recovery());
      for (const [c, a] of [
        ['a', 1_000],
        ['b', 2_000],
        ['c', 3_000],
        ['d', 4_000],
      ] as const) {
        await store.addEntry(id(c), a, sealed(c));
      }
      assert.deepEqual(ids(await store.entriesBetween(2_000, 4_000, 10)), [
        id('b'),
        id('c'),
      ]);
      assert.deepEqual(ids(await store.entriesBetween(1_000, 5_000, 2)), [
        id('a'),
        id('b'),
      ]);
      assert.deepEqual(ids(await store.entriesBetween(4_001, 9_000, 10)), []);
      assert.deepEqual(ids(await store.allEntries()), [
        id('a'),
        id('b'),
        id('c'),
        id('d'),
      ]);
    });

    test('a malformed stored entry is refused, not served', async () => {
      await local.raw.send(['HSET', 'diary:entries', id('a'), '{"v":1,"iv":"bad"}']);
      await local.raw.send(['ZADD', 'diary:timeline', '1000', id('a')]);
      await assert.rejects(store.listTimeline({ limit: 10 }), /malformed/);
      await assert.rejects(store.allEntries(), /malformed/);
    });

    test('agents need a diary, never share an id, and stop at the limit', async () => {
      assert.equal(await store.addAgent(id('a'), agent('a', 1)), 'uninitialized');
      assert.equal(await local.raw.send(['EXISTS', 'diary:agents']), 0);
      await store.initDiary(CID, wrap(), recovery());

      assert.equal(await store.addAgent(id('a'), agent('first', 1)), 'added');
      assert.equal(await store.addAgent(id('a'), agent('second', 2)), 'exists');
      assert.equal((await store.getAgent(id('a')))?.label, 'first');
      const letters = 'bcdefghijklmnop';
      for (let i = 1; i < DIARY_AGENTS_MAX; i++) {
        assert.equal(
          await store.addAgent(id(letters[i]), agent(`n${i}`, i + 1)),
          'added'
        );
      }
      assert.equal(await store.addAgent(id('z'), agent('over', 99)), 'full');
      assert.equal(await store.getAgent(id('z')), null);
      assert.equal(await local.raw.send(['HLEN', 'diary:agents']), DIARY_AGENTS_MAX);
    });

    test('agents list newest first with their last use; removal clears both', async () => {
      await store.initDiary(CID, wrap(), recovery());
      await store.addAgent(id('a'), agent('old', 1_000));
      await store.addAgent(id('b'), agent('new', 2_000));
      await store.touchAgent(id('a'), 5_000);
      const listed = await store.listAgents();
      assert.deepEqual(
        listed.map((x) => [x.id, x.label, x.used]),
        [
          [id('b'), 'new', null],
          [id('a'), 'old', 5_000],
        ]
      );

      assert.equal(await store.removeAgent(id('a')), true);
      assert.equal(await store.getAgent(id('a')), null);
      assert.equal(await local.raw.send(['HEXISTS', 'diary:agent-used', id('a')]), 0);
      assert.deepEqual(
        (await store.listAgents()).map((x) => x.id),
        [id('b')]
      );
      assert.equal(await store.removeAgent(id('a')), false);
    });

    test('the export holds the diary, ciphertext only, and no agent', async () => {
      await store.initDiary(CID, wrap('A'), recovery('R'));
      await store.addEntry(id('b'), 2_000, sealed('b'));
      await store.addEntry(id('a'), 1_000, sealed('a'));
      await store.addAgent(id('g'), agent('agent', 1));
      await store.touchAgent(id('g'), 3_000);
      const out = await store.exportAll();
      assert.equal(out.v, 2);
      assert.deepEqual(Object.keys(out).sort(), [
        'entries',
        'exportedAt',
        'keys',
        'recovery',
        'v',
      ]);
      assert.deepEqual(out.recovery, recovery('R'));
      assert.deepEqual(out.keys, { [CID]: wrap('A') });
      assert.deepEqual(out.entries, [
        { id: id('a'), v: 1, ...sealed('a'), a: 1_000 },
        { id: id('b'), v: 1, ...sealed('b'), a: 2_000 },
      ]);
      assert.doesNotMatch(JSON.stringify(out), new RegExp(`${id('g')}|${b64(43, 'h')}`));
    });
  }
);
