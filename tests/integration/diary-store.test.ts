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
import { DIARY_AGENTS_MAX, DIARY_ENTRY_CT_MAX } from '@/lib/validation';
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
const MANAGE = 'm'.repeat(43);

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
      // Both test passkeys are current unless a test says otherwise: init
      // refuses a passkey that is gone.
      await local.raw.send(['HSET', 'diary:cred-cids', CID, 'a', OTHER, 'b']);
    });

    const ids = (entries: { id: string }[]) => entries.map((e) => e.id);

    test('init creates the diary once; a second init changes nothing', async () => {
      assert.equal(await store.getRecovery(), null);
      assert.equal(await store.getManageHash(), null);
      assert.equal(
        await store.initDiary(CID, wrap('A'), recovery('R'), MANAGE),
        'created'
      );
      assert.equal(
        await store.initDiary(OTHER, wrap('B'), recovery('S'), 'n'.repeat(43)),
        'exists'
      );
      assert.deepEqual(await store.getRecovery(), recovery('R'));
      assert.deepEqual(await store.getKeyWrap(CID), wrap('A'));
      assert.equal(await store.getKeyWrap(OTHER), null);
      assert.equal(await store.getManageHash(), MANAGE);
    });

    test('init never runs over a proof hash left without a recovery record', async () => {
      await local.raw.send(['SET', 'diary:manage', 'n'.repeat(43)]);
      assert.equal(
        await store.initDiary(CID, wrap('A'), recovery('R'), MANAGE),
        'exists'
      );
      assert.equal(await store.getRecovery(), null);
      assert.equal(await store.getManageHash(), 'n'.repeat(43));
    });

    test('init refuses a passkey that was replaced after its session was checked', async () => {
      await local.raw.send(['HDEL', 'diary:cred-cids', CID]);
      assert.equal(await store.initDiary(CID, wrap('A'), recovery('R'), MANAGE), 'gone');
      assert.equal(
        await local.raw.send(['EXISTS', 'diary:recovery', 'diary:keys', 'diary:manage']),
        0
      );
    });

    test('the diary counts as created once any key init refuses over exists', async () => {
      assert.equal(await store.diaryCreated(), false);
      for (const created of [
        ['SET', 'diary:recovery', '{"v":1}'],
        ['HSET', 'diary:keys', CID, '{"w":1}'],
        ['ZADD', 'diary:timeline', '1000', id('a')],
        ['SET', 'diary:manage', MANAGE],
      ]) {
        await local.raw.send(['FLUSHALL']);
        await local.raw.send(created);
        assert.equal(await store.diaryCreated(), true, created[1]);
        assert.equal(await store.initDiary(CID, wrap(), recovery(), MANAGE), 'exists');
      }
    });

    test('init never runs over wraps or entries left without a recovery record', async () => {
      await local.raw.send(['HSET', 'diary:keys', CID, JSON.stringify(wrap('A'))]);
      assert.equal(
        await store.initDiary(OTHER, wrap('B'), recovery('S'), MANAGE),
        'exists'
      );
      assert.equal(await store.getRecovery(), null);
      assert.equal(await store.getKeyWrap(OTHER), null);

      await local.raw.send(['DEL', 'diary:keys']);
      await local.raw.send(['ZADD', 'diary:timeline', '1000', id('a')]);
      assert.equal(
        await store.initDiary(CID, wrap('C'), recovery('T'), MANAGE),
        'exists'
      );
      assert.equal(await store.getKeyWrap(CID), null);
    });

    test('link adds a current passkey, never replaces one, and needs a diary', async () => {
      await local.raw.send(['HSET', 'diary:cred-cids', CID, 'a', OTHER, 'b']);
      assert.equal(await store.linkKey(CID, wrap('A')), 'uninitialized');
      assert.equal(await store.getKeyWrap(CID), null);
      await store.initDiary(CID, wrap('A'), recovery(), MANAGE);
      assert.equal(await store.linkKey(OTHER, wrap('B')), 'linked');
      assert.equal(await store.linkKey(OTHER, wrap('C')), 'exists');
      assert.equal(await store.linkKey(CID, wrap('D')), 'exists');
      assert.deepEqual(await store.getKeyWrap(OTHER), wrap('B'));
      assert.deepEqual(await store.getKeyWrap(CID), wrap('A'));
    });

    test('link refuses a passkey removed or suspended a moment ago', async () => {
      await local.raw.send(['HDEL', 'diary:cred-cids', OTHER]);
      await store.initDiary(CID, wrap('A'), recovery(), MANAGE);
      assert.equal(await store.linkKey(OTHER, wrap('B')), 'gone');
      assert.equal(await store.getKeyWrap(OTHER), null);
    });

    test('an entry needs a diary, and is never half written', async () => {
      assert.equal(await store.addEntry(id('a'), 1_000, sealed('a')), 'uninitialized');
      assert.equal(
        await local.raw.send(['EXISTS', 'diary:entries', 'diary:timeline']),
        0
      );

      await store.initDiary(CID, wrap(), recovery(), MANAGE);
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
      assert.deepEqual(await store.listTimeline({ limit: 10 }), {
        entries: [],
        next: null,
      });
      assert.equal(await local.raw.send(['GET', 'diary:bytes']), '0');
    });

    test('a full diary refuses the next entry and stores nothing of it', async () => {
      await store.initDiary(CID, wrap(), recovery(), MANAGE);
      // The real caps are 100 000 entries and 64 MiB; the script takes them as
      // ARGV[4] and ARGV[5].
      const add = (c: string, a: number, max = '2', bytes = '1000000') =>
        local.raw.send([
          'EVAL',
          store.ADD_ENTRY_LUA,
          '4',
          'diary:recovery',
          'diary:entries',
          'diary:timeline',
          'diary:bytes',
          id(c),
          JSON.stringify({ v: 1, ...sealed(c) }).slice(0, -1),
          String(a),
          max,
          bytes,
          '1000',
        ]);
      assert.equal(await add('a', 1_000), 1);
      assert.equal(await add('b', 2_000), 1);
      assert.equal(await add('c', 3_000), -2);
      assert.equal(await local.raw.send(['HEXISTS', 'diary:entries', id('c')]), 0);
      assert.equal(await local.raw.send(['ZCARD', 'diary:timeline']), 2);
      // Deleting one makes room again.
      await store.deleteEntry(id('a'));
      assert.equal(await add('c', 3_000), 1);
      // The byte cap refuses too, before anything is written.
      const held = Number(await local.raw.send(['GET', 'diary:bytes']));
      assert.equal(await add('d', 4_000, '10', String(held + 10)), -2);
      assert.equal(await local.raw.send(['HEXISTS', 'diary:entries', id('d')]), 0);
      assert.equal(Number(await local.raw.send(['GET', 'diary:bytes'])), held);
      // With no diary the script refuses before the cap.
      await local.raw.send(['DEL', 'diary:recovery']);
      assert.equal(await add('d', 4_000, '10'), -1);
      assert.equal(store.DIARY_ENTRIES_MAX, 100_000);
      assert.equal(store.DIARY_BYTES_MAX, 64 * 1024 * 1024);
    });

    test('the byte count follows every add and delete', async () => {
      await store.initDiary(CID, wrap(), recovery(), MANAGE);
      await store.addEntry(id('a'), 1_000, sealed('a'));
      await store.addEntry(id('b'), 2_000, sealed('b'));
      const stored = (await local.raw.send(['HVALS', 'diary:entries'])) as string[];
      assert.equal(
        Number(await local.raw.send(['GET', 'diary:bytes'])),
        stored.reduce((n, v) => n + Buffer.byteLength(v), 0)
      );
      await store.deleteEntry(id('a'));
      await store.deleteEntry(id('b'));
      assert.equal(await local.raw.send(['GET', 'diary:bytes']), '0');
    });

    test('an entry too long for the read schema is refused before Redis', async () => {
      await store.initDiary(CID, wrap(), recovery(), MANAGE);
      const huge = { iv: b64(16, 'h'), ct: b64(DIARY_ENTRY_CT_MAX + 1, 'h') };
      assert.equal(await store.addEntry(id('h'), 1_000, huge), 'too-long');
      assert.equal(await local.raw.send(['EXISTS', 'diary:entries', 'diary:bytes']), 0);
      // The longest allowed one is stored and reads back.
      const max = { iv: b64(16, 'm'), ct: b64(DIARY_ENTRY_CT_MAX, 'm') };
      assert.equal(await store.addEntry(id('m'), 1_000, max), 'added');
      assert.deepEqual(ids((await store.listTimeline({ limit: 10 })).entries), [id('m')]);
    });

    test('the timeline is newest first, and `before` is exclusive', async () => {
      await store.initDiary(CID, wrap(), recovery(), MANAGE);
      for (const [c, a] of [
        ['c', 3_000],
        ['a', 1_000],
        ['e', 5_000],
        ['b', 2_000],
        ['d', 4_000],
      ] as const) {
        await store.addEntry(id(c), a, sealed(c));
      }
      const page = async (opts: { before?: number; limit: number }) =>
        ids((await store.listTimeline(opts)).entries);
      assert.deepEqual(await page({ limit: 10 }), [
        id('e'),
        id('d'),
        id('c'),
        id('b'),
        id('a'),
      ]);
      assert.deepEqual(await page({ limit: 2 }), [id('e'), id('d')]);
      assert.deepEqual(await page({ before: 4_000, limit: 2 }), [id('c'), id('b')]);
      assert.deepEqual(await page({ before: 1_000, limit: 2 }), []);
      const first = await store.listTimeline({ limit: 1 });
      assert.deepEqual(first, {
        entries: [{ id: id('e'), v: 1, ...sealed('e'), a: 5_000 }],
        next: 5_000,
      });
      // A page that holds the rest says so.
      assert.equal((await store.listTimeline({ before: 2_000, limit: 2 })).next, null);
    });

    test('a page whose last entry is unreadable still says where the next one starts', async () => {
      await store.initDiary(CID, wrap(), recovery(), MANAGE);
      for (const [c, a] of [
        ['a', 1_000],
        ['b', 2_000],
        ['c', 3_000],
      ] as const) {
        await store.addEntry(id(c), a, sealed(c));
      }
      await local.raw.send(['HSET', 'diary:entries', id('b'), 'not json']);
      const first = await store.listTimeline({ limit: 2 });
      assert.deepEqual(ids(first.entries), [id('c')]);
      // From the timeline's score for `b`, not from the last entry shown.
      assert.equal(first.next, 2_000);
      assert.deepEqual(
        ids((await store.listTimeline({ before: first.next ?? 0, limit: 2 })).entries),
        [id('a')]
      );
    });

    test('a page stops at its byte budget and the next one picks up after it', async () => {
      await store.initDiary(CID, wrap(), recovery(), MANAGE);
      const big = (c: string) => ({ iv: b64(16, c), ct: b64(DIARY_ENTRY_CT_MAX, c) });
      const letters = 'abcdefghijklmnop';
      for (let i = 0; i < letters.length; i++) {
        await store.addEntry(id(letters[i]), 1_000 * (i + 1), big(letters[i]));
      }
      const seen: string[] = [];
      let before: number | undefined;
      for (;;) {
        const { entries, next } = await store.listTimeline({ before, limit: 100 });
        assert.ok(entries.reduce((n, e) => n + e.ct.length, 0) <= 2_000_000);
        seen.push(...ids(entries));
        if (next === null) break;
        before = next;
      }
      assert.deepEqual(
        seen,
        [...letters].reverse().map((c) => id(c))
      );
    });

    test('entries at the same instant all land, a millisecond apart, in one call', async () => {
      await store.initDiary(CID, wrap(), recovery(), MANAGE);
      await store.addEntry(id('a'), 1_000, sealed('a'));
      // The script finds the first free millisecond itself, within ARGV[6].
      const add = (c: string, nudge: string) =>
        local.raw.send([
          'EVAL',
          store.ADD_ENTRY_LUA,
          '4',
          'diary:recovery',
          'diary:entries',
          'diary:timeline',
          'diary:bytes',
          id(c),
          JSON.stringify({ v: 1, ...sealed(c) }).slice(0, -1),
          '1000',
          '10',
          '1000000',
          nudge,
        ]);
      assert.equal(await add('z', '0'), -3);
      assert.equal(await local.raw.send(['HEXISTS', 'diary:entries', id('z')]), 0);

      // addEntry moves the instant forward, ciphertext unchanged.
      assert.equal(await store.addEntry(id('b'), 1_000, sealed('b')), 'added');
      assert.equal(await store.addEntry(id('c'), 1_000, sealed('c')), 'added');
      // A gap is filled first: 1_004 is taken, 1_003 is free.
      await store.addEntry(id('d'), 1_004, sealed('d'));
      assert.equal(await store.addEntry(id('e'), 1_000, sealed('e')), 'added');
      assert.deepEqual(await store.allEntries(), [
        { id: id('a'), v: 1, ...sealed('a'), a: 1_000 },
        { id: id('b'), v: 1, ...sealed('b'), a: 1_001 },
        { id: id('c'), v: 1, ...sealed('c'), a: 1_002 },
        { id: id('e'), v: 1, ...sealed('e'), a: 1_003 },
        { id: id('d'), v: 1, ...sealed('d'), a: 1_004 },
      ]);
      assert.equal(await local.raw.send(['ZSCORE', 'diary:timeline', id('b')]), '1001');

      // Paging with `next` misses none of them.
      const first = await store.listTimeline({ limit: 2 });
      assert.deepEqual(ids(first.entries), [id('d'), id('e')]);
      assert.deepEqual(
        ids((await store.listTimeline({ before: first.next ?? 0, limit: 10 })).entries),
        [id('c'), id('b'), id('a')]
      );

      // An id already stored is still 'exists', whatever instant it asks for.
      assert.equal(await store.addEntry(id('b'), 1_000, sealed('x')), 'exists');
      assert.equal(await local.raw.send(['ZCARD', 'diary:timeline']), 5);
    });

    test('when every nearby millisecond is taken, the entry is refused in one call', async () => {
      await store.initDiary(CID, wrap(), recovery(), MANAGE);
      const pairs: string[] = [];
      for (let ms = 1_000; ms <= 2_000; ms++) pairs.push(String(ms), `x${ms}`);
      await local.raw.send(['ZADD', 'diary:timeline', ...pairs]);
      assert.equal(await store.addEntry(id('b'), 1_000, sealed('b')), 'busy');
      assert.equal(await local.raw.send(['HEXISTS', 'diary:entries', id('b')]), 0);
      // One millisecond past the window is free.
      await local.raw.send(['ZREM', 'diary:timeline', 'x2000']);
      assert.equal(await store.addEntry(id('b'), 1_000, sealed('b')), 'added');
      assert.equal(await local.raw.send(['ZSCORE', 'diary:timeline', id('b')]), '2000');
    });

    test('a range is oldest first, includes its start and excludes its end', async () => {
      await store.initDiary(CID, wrap(), recovery(), MANAGE);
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

    test('a malformed stored entry is left out; the rest are served', async () => {
      await store.initDiary(CID, wrap(), recovery(), MANAGE);
      await store.addEntry(id('b'), 2_000, sealed('b'));
      await local.raw.send(['HSET', 'diary:entries', id('a'), '{"v":1,"iv":"bad"}']);
      await local.raw.send(['ZADD', 'diary:timeline', '1000', id('a')]);
      assert.deepEqual(ids((await store.listTimeline({ limit: 10 })).entries), [id('b')]);
      assert.deepEqual(ids(await store.allEntries()), [id('b')]);
      assert.deepEqual(ids((await store.exportAll()).entries), [id('b')]);
    });

    test('agents need a diary, never share an id, and stop at the limit', async () => {
      assert.equal(await store.addAgent(id('a'), agent('a', 1)), 'uninitialized');
      assert.equal(await local.raw.send(['EXISTS', 'diary:agents']), 0);
      await store.initDiary(CID, wrap(), recovery(), MANAGE);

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
      await store.initDiary(CID, wrap(), recovery(), MANAGE);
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

    test('keep marks only a connection that exists; removal clears it too', async () => {
      await store.initDiary(CID, wrap(), recovery(), MANAGE);
      await store.addAgent(id('a'), agent('a', 1_000));
      assert.equal(await store.keepAgent(id('a'), 7_000), true);
      assert.equal(await store.keepAgent(id('b'), 7_000), false);
      assert.equal(await local.raw.send(['HEXISTS', 'diary:agent-kept', id('b')]), 0);
      const [listed] = await store.listAgents();
      assert.deepEqual([listed.id, listed.used, listed.kept], [id('a'), null, 7_000]);
      assert.deepEqual(await store.agentActivity(id('a')), { used: null, kept: 7_000 });

      assert.equal(await store.removeAgent(id('a')), true);
      assert.equal(await local.raw.send(['HEXISTS', 'diary:agent-kept', id('a')]), 0);
      assert.equal(await store.keepAgent(id('a'), 8_000), false);
    });

    test('an entry instant is read without its ciphertext', async () => {
      await store.initDiary(CID, wrap(), recovery(), MANAGE);
      await store.addEntry(id('a'), 4_000, sealed('a'));
      assert.equal(await store.entryInstant(id('a')), 4_000);
      assert.equal(await store.entryInstant(id('b')), null);
    });

    test('a timeline page can stop at an instant', async () => {
      await store.initDiary(CID, wrap(), recovery(), MANAGE);
      for (const [c, a] of [
        ['a', 1_000],
        ['b', 2_000],
        ['c', 3_000],
      ] as const) {
        await store.addEntry(id(c), a, sealed(c));
      }
      const page = await store.listTimeline({ since: 2_000, limit: 10 });
      assert.deepEqual(ids(page.entries), [id('c'), id('b')]);
      assert.equal(page.next, null);
    });

    test('the export holds the diary, ciphertext only, and no agent', async () => {
      await store.initDiary(CID, wrap('A'), recovery('R'), MANAGE);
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
