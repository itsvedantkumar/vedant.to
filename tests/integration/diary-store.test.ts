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
          '0',
          '',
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

    test('no store reply carries more than a page of entries, however large they are', async (t) => {
      await store.initDiary(CID, wrap(), recovery(), MANAGE);
      const letters = 'abcdefghijklmnopqrstuvwxyz0123';
      const want = [...letters].map((c, i) => ({
        id: id(c),
        v: 1 as const,
        iv: b64(16, c),
        ct: b64(DIARY_ENTRY_CT_MAX, c),
        a: 1_000 * (i + 1),
      }));
      for (const { id: entry, iv, ct, a } of want) {
        assert.equal(await store.addEntry(entry, a, { iv, ct }), 'added');
      }
      // A malformed entry hides nothing after it.
      await local.raw.send(['HSET', 'diary:entries', id('Z'), 'not json']);
      await local.raw.send(['ZADD', 'diary:timeline', '5500', id('Z')]);

      const send = globalThis.fetch;
      let largest = 0;
      t.mock.method(globalThis, 'fetch', async (...args: Parameters<typeof fetch>) => {
        const res = await send(...args);
        largest = Math.max(largest, (await res.clone().text()).length);
        return res;
      });
      // The reply is base64: a third larger than what it carries.
      const REPLY_MAX = 2_800_000;

      const seen: string[] = [];
      let before: number | undefined;
      do {
        const page = await store.listTimeline({ before, limit: 100 });
        seen.push(...ids(page.entries));
        before = page.next ?? undefined;
      } while (before !== undefined);
      assert.deepEqual(seen, ids(want).reverse());
      assert.ok(largest < REPLY_MAX, `timeline: ${largest}`);

      largest = 0;
      const out = await store.exportAll();
      assert.deepEqual(out.entries, want);
      assert.ok(largest < REPLY_MAX, `export: ${largest}`);

      largest = 0;
      const range = await store.entriesBetween(0, 100_000, 100);
      assert.deepEqual(range.entries, want.slice(0, range.entries.length));
      assert.ok(range.entries.length > 5);
      assert.equal(range.cut, true);
      assert.ok(largest < REPLY_MAX, `range: ${largest}`);
    });

    test('an export of thousands of small entries and files misses none', async () => {
      await store.initDiary(CID, wrap(), recovery(), MANAGE);
      const n = 4_500;
      const key = (i: number) => String(i).padStart(16, 'e');
      const entries: string[] = [];
      const files: string[] = [];
      for (let i = 0; i < n; i++) {
        entries.push(key(i), JSON.stringify({ v: 1, ...sealed('a'), a: i }));
        files.push(key(i), JSON.stringify({ v: 1, e: key(i), ...photo(10, 1) }));
      }
      await local.raw.send(['HSET', 'diary:entries', ...entries]);
      await local.raw.send(['HSET', 'diary:photos', ...files]);
      const out = await store.exportAll();
      assert.deepEqual(
        ids(out.entries),
        Array.from({ length: n }, (_, i) => key(i))
      );
      assert.equal(new Set(ids(out.photos)).size, n);
      assert.equal((await store.claimedPhotoIds()).length, n);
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
          '0',
          '',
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
      const between = async (start: number, end: number, limit: number) => {
        const { entries, cut } = await store.entriesBetween(start, end, limit);
        return [ids(entries), cut];
      };
      assert.deepEqual(await between(2_000, 4_000, 10), [[id('b'), id('c')], false]);
      assert.deepEqual(await between(1_000, 5_000, 2), [[id('a'), id('b')], true]);
      assert.deepEqual(await between(1_000, 5_000, 4), [
        [id('a'), id('b'), id('c'), id('d')],
        false,
      ]);
      assert.deepEqual(await between(4_001, 9_000, 10), [[], false]);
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
      assert.equal(await store.addAgent(id('a'), agent('a', 1), CID), 'uninitialized');
      assert.equal(await local.raw.send(['EXISTS', 'diary:agents']), 0);
      await store.initDiary(CID, wrap(), recovery(), MANAGE);

      assert.equal(await store.addAgent(id('a'), agent('first', 1), CID), 'added');
      assert.equal(await store.addAgent(id('a'), agent('second', 2), CID), 'exists');
      assert.equal((await store.getAgent(id('a')))?.label, 'first');
      const letters = 'bcdefghijklmnop';
      for (let i = 1; i < DIARY_AGENTS_MAX; i++) {
        assert.equal(
          await store.addAgent(id(letters[i]), agent(`n${i}`, i + 1), CID),
          'added'
        );
      }
      assert.equal(await store.addAgent(id('z'), agent('over', 99), CID), 'full');
      assert.equal(await store.getAgent(id('z')), null);
      assert.equal(await local.raw.send(['HLEN', 'diary:agents']), DIARY_AGENTS_MAX);
    });

    test('a passkey removed or suspended a moment ago connects no agent', async () => {
      await store.initDiary(CID, wrap(), recovery(), MANAGE);
      await local.raw.send(['HDEL', 'diary:cred-cids', OTHER]);
      assert.equal(await store.addAgent(id('a'), agent('a', 1), OTHER), 'gone');
      assert.equal(await local.raw.send(['EXISTS', 'diary:agents']), 0);
      assert.equal(await store.addAgent(id('a'), agent('a', 1), CID), 'added');
    });

    test('agents list newest first with their last use; removal clears both', async () => {
      await store.initDiary(CID, wrap(), recovery(), MANAGE);
      await store.addAgent(id('a'), agent('old', 1_000), CID);
      await store.addAgent(id('b'), agent('new', 2_000), CID);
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
      await store.addAgent(id('a'), agent('a', 1_000), CID);
      const idle = store.AGENT_IDLE_DAYS * 86_400_000;
      assert.equal(await store.keepAgent(id('a'), 7_000), 7_000 + idle);
      assert.equal(await store.keepAgent(id('b'), 7_000), null);
      assert.equal(await local.raw.send(['HEXISTS', 'diary:agent-kept', id('b')]), 0);
      const [listed] = await store.listAgents();
      assert.deepEqual([listed.id, listed.used, listed.kept], [id('a'), null, 7_000]);
      assert.deepEqual(await store.agentActivity(id('a')), { used: null, kept: 7_000 });

      await store.touchAgent(id('a'), 8_000);
      assert.equal(await store.removeAgent(id('a')), true);
      for (const key of ['diary:agents', 'diary:agent-kept', 'diary:agent-used']) {
        assert.equal(await local.raw.send(['HEXISTS', key, id('a')]), 0, key);
      }
      assert.equal(await store.keepAgent(id('a'), 8_000), null);
    });

    test('keep and expiry removal each decide on the latest use and keep', async () => {
      await store.initDiary(CID, wrap(), recovery(), MANAGE);
      const idle = store.AGENT_IDLE_DAYS * 86_400_000;
      await store.addAgent(id('a'), agent('a', 1_000), CID);
      await store.addAgent(id('b'), agent('b', 1_000), CID);
      await store.touchAgent(id('b'), 5_000);

      // Past its idle days, keep does not revive a link: it removes it.
      assert.equal(await store.keepAgent(id('a'), 1_000 + idle + 1), 'expired');
      for (const key of ['diary:agents', 'diary:agent-kept', 'diary:agent-used']) {
        assert.equal(await local.raw.send(['HEXISTS', key, id('a')]), 0, key);
      }
      // A use after the caller's reading saves a link from expiry removal...
      assert.equal(
        await store.removeExpiredAgent(id('b'), 1_000, 1_000 + idle + 1),
        'active'
      );
      assert.ok(await store.getAgent(id('b')));
      // ...and a keep does too, while one truly idle is removed, all three keys.
      assert.equal(await store.keepAgent(id('b'), 5_000 + idle), 5_000 + 2 * idle);
      assert.equal(
        await store.removeExpiredAgent(id('b'), 1_000, 5_000 + 2 * idle),
        'active'
      );
      assert.equal(
        await store.removeExpiredAgent(id('b'), 1_000, 5_000 + 2 * idle + 1),
        'removed'
      );
      // Another request removed it first: gone is not the same as in use.
      assert.equal(
        await store.removeExpiredAgent(id('b'), 1_000, 5_000 + 2 * idle + 1),
        'gone'
      );
      assert.equal(await store.removeAgent(id('b')), false);
      for (const key of ['diary:agents', 'diary:agent-kept', 'diary:agent-used']) {
        assert.equal(await local.raw.send(['HEXISTS', key, id('b')]), 0, key);
      }
    });

    test('a budget counted in bytes is spent by size, each id its own', async () => {
      // Dynamic for the store's reason: lib/redis.ts reads its variables at import.
      const { limitStrict, makeRatelimit } = await import('@/lib/ratelimit');
      const budget = makeRatelimit('test-bytes', 1_000, '24 h');
      assert.ok(budget);
      assert.equal(await limitStrict(budget, 'a', 600), true);
      assert.equal(await limitStrict(budget, 'a', 600), false);
      assert.equal(await limitStrict(budget, 'b', 600), true);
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
      await store.addAgent(id('g'), agent('agent', 1), CID);
      await store.touchAgent(id('g'), 3_000);
      const out = await store.exportAll();
      assert.equal(out.v, 2);
      assert.deepEqual(Object.keys(out).sort(), [
        'entries',
        'exportedAt',
        'keys',
        'photos',
        'recovery',
        'v',
      ]);
      assert.deepEqual(out.recovery, recovery('R'));
      assert.deepEqual(out.keys, {});
      assert.deepEqual(out.entries, [
        { id: id('a'), v: 1, ...sealed('a'), a: 1_000 },
        { id: id('b'), v: 1, ...sealed('b'), a: 2_000 },
      ]);
      assert.doesNotMatch(JSON.stringify(out), new RegExp(`${id('g')}|${b64(43, 'h')}`));
    });

    // --- photos ---------------------------------------------------------------

    const HOUR = 3_600_000;
    const photo = (b: number, at = Date.now()) => ({
      b,
      t: 'image/jpeg' as const,
      w: 30,
      h: 20,
      at,
    });
    const record = async (photoId: string) =>
      JSON.parse(String(await local.raw.send(['HGET', 'diary:photos', photoId])));
    const AGENT = b64(16, 'n');
    const bytesAt = async (key: string) => Number(await local.raw.send(['GET', key]));
    /** The diary, with the connection AGENT on. */
    const initWithAgent = async () => {
      await store.initDiary(CID, wrap('A'), recovery('R'), MANAGE);
      assert.equal(await store.addAgent(AGENT, agent('phone', 1), CID), 'added');
    };

    test('a connection turned off stores no file and no entry; the owner still does', async () => {
      await initWithAgent();
      await store.addPendingPhoto(id('p'), photo(10), AGENT);
      assert.equal(await store.removeAgent(AGENT), true);

      assert.equal(await store.addPendingPhoto(id('q'), photo(20), AGENT), 'gone');
      assert.equal(
        await store.addEntry(id('a'), 1_000, sealed('a'), [id('p')], AGENT),
        'gone'
      );
      assert.equal(await store.addEntry(id('a'), 1_000, sealed('a'), [], AGENT), 'gone');
      assert.deepEqual(await store.allEntries(), []);
      assert.equal(await local.raw.send(['HLEN', 'diary:photos']), 1);
      assert.equal(await bytesAt('diary:photo-bytes'), 10);
      // The file it stored before can still be undone.
      assert.equal(await store.dropPendingPhoto(id('p'), AGENT), true);
      assert.equal(await bytesAt('diary:photo-bytes'), 0);

      assert.equal(
        await store.addPendingPhoto(id('w'), photo(5), store.OWNER_UPLOADER),
        'added'
      );
      assert.equal(await store.addEntry(id('b'), 1_000, sealed('b'), [id('w')]), 'added');
    });

    test('an upload is pending, counted, and capped by the photo bytes', async () => {
      assert.equal(
        await store.addPendingPhoto(id('p'), photo(100), AGENT),
        'uninitialized'
      );
      await initWithAgent();
      assert.equal(await store.addPendingPhoto(id('p'), photo(100), AGENT), 'added');
      assert.equal(await store.addPendingPhoto(id('p'), photo(100), AGENT), 'exists');
      assert.deepEqual(await record(id('p')), {
        v: 1,
        e: null,
        ...photo(100, (await record(id('p'))).at),
      });
      assert.ok(await store.pendingPhoto(id('p')));
      assert.equal(await store.livePhoto(id('p')), null);
      assert.equal(Number(await local.raw.send(['GET', 'diary:photo-bytes'])), 100);
      await local.raw.send([
        'SET',
        'diary:photo-bytes',
        String(store.DIARY_PHOTO_BYTES_MAX - 50),
      ]);
      assert.equal(await store.addPendingPhoto(id('q'), photo(51), AGENT), 'full');
      assert.equal(await store.addPendingPhoto(id('q'), photo(50), AGENT), 'added');
    });

    test('one connection stores at most a day’s photo budget in any 24 hours', async () => {
      await initWithAgent();
      const DAY = 24 * HOUR;
      const max = store.PHOTO_AGENT_BYTES_PER_DAY;
      const now = Date.now();
      const early = photo(max - 10, now - DAY + 60_000);
      assert.equal(await store.addPendingPhoto(id('a'), early, AGENT), 'added');
      assert.equal(await store.addPendingPhoto(id('b'), photo(11, now), AGENT), 'budget');
      assert.equal(await store.addPendingPhoto(id('b'), photo(10, now), AGENT), 'added');
      // Another connection has its own budget.
      const other = b64(16, 'o');
      await store.addAgent(other, agent('laptop', 2), CID);
      assert.equal(await store.addPendingPhoto(id('c'), photo(11, now), other), 'added');
      // A day after the early upload, its bytes have left the window.
      const later = photo(max - 10, now + 60_000);
      assert.equal(await store.addPendingPhoto(id('d'), later, AGENT), 'added');
      const ttl = Number(await local.raw.send(['PTTL', `diary:photo-budget:${AGENT}`]));
      assert.ok(ttl > DAY - 60_000 && ttl <= DAY, String(ttl));
    });

    test('an entry claims its pending photos in the same script, or nothing is stored', async () => {
      await initWithAgent();
      await store.addPendingPhoto(id('p'), photo(10), AGENT);
      await store.addPendingPhoto(id('q'), photo(20), AGENT);
      await store.addPendingPhoto(id('o'), photo(30, Date.now() - HOUR - 1_000), AGENT);

      // An unknown, expired or repeated photo: no entry, and the good photo
      // stays pending.
      for (const bad of [id('u'), id('o'), id('p')]) {
        assert.equal(
          await store.addEntry(id('x'), 1_000, sealed('x'), [id('p'), bad]),
          'photo-gone'
        );
      }
      assert.deepEqual(await store.allEntries(), []);
      assert.ok(await store.pendingPhoto(id('p')));

      assert.equal(
        await store.addEntry(id('a'), 1_000, sealed('a'), [id('p'), id('q')], AGENT),
        'added'
      );
      assert.equal((await record(id('p'))).e, id('a'));
      assert.deepEqual(await record(id('q')), {
        v: 1,
        e: id('a'),
        ...photo(20, (await record(id('q'))).at),
      });
      assert.equal(await local.raw.send(['ZCARD', 'diary:photo-pending']), 1);
      assert.equal(
        await local.raw.send(['HGET', 'diary:entry-photos', id('a')]),
        `${id('p')} ${id('q')}`
      );
      assert.equal((await store.livePhoto(id('q')))?.e, id('a'));
      // Claimed once: a second entry cannot take it.
      assert.equal(
        await store.addEntry(id('b'), 2_000, sealed('b'), [id('p')]),
        'photo-gone'
      );
    });

    test('deleting an entry moves its photos and their bytes to the trash', async () => {
      await initWithAgent();
      await store.addPendingPhoto(id('p'), photo(10), AGENT);
      await store.addEntry(id('a'), 1_000, sealed('a'), [id('p')]);
      await store.addEntry(id('b'), 2_000, sealed('b'));
      const before = Date.now();
      assert.equal(await store.deleteEntry(id('a')), true);
      assert.equal(await store.deleteEntry(id('b')), true);
      const trashedAt = Number(
        await local.raw.send(['ZSCORE', 'diary:photo-trash', id('p')])
      );
      assert.ok(trashedAt >= before && trashedAt <= Date.now());
      assert.equal(await local.raw.send(['ZCARD', 'diary:photo-trash']), 1);
      assert.equal(await local.raw.send(['EXISTS', 'diary:entry-photos']), 0);
      assert.equal(await store.livePhoto(id('p')), null);
      // The record and its R2 bytes stay until the purge, counted as trash.
      assert.equal((await record(id('p'))).e, id('a'));
      assert.equal(await bytesAt('diary:photo-bytes'), 0);
      assert.equal(await bytesAt('diary:photo-trash-bytes'), 10);
    });

    test('a dropped upload is undone in full; a claimed or trashed file is left alone', async () => {
      await initWithAgent();
      const budget = `diary:photo-budget:${AGENT}`;
      const state = async () => ({
        photos: await local.raw.send(['HGETALL', 'diary:photos']),
        pending: await local.raw.send(['ZRANGE', 'diary:photo-pending', '0', '-1']),
        bytes: await bytesAt('diary:photo-bytes'),
        budget: await local.raw.send(['ZRANGE', budget, '0', '-1']),
      });
      await store.addPendingPhoto(id('k'), photo(4), AGENT); // claimed by an entry
      await store.addPendingPhoto(id('t'), photo(8), AGENT); // trashed with its entry
      await store.addEntry(id('a'), 1_000, sealed('a'), [id('k')]);
      await store.addEntry(id('b'), 2_000, sealed('b'), [id('t')]);
      await store.deleteEntry(id('b'));
      const before = await state();
      const voice = { b: 300, t: 'audio/ogg' as const, w: 0, h: 0, at: Date.now() };
      assert.equal(await store.addPendingPhoto(id('v'), voice, AGENT), 'added');
      assert.notDeepEqual(await state(), before);
      const afterUpload = await state();

      // Only the connection that uploaded it can drop it.
      assert.equal(await store.dropPendingPhoto(id('v'), 'another agent'), false);
      assert.deepEqual(await state(), afterUpload);
      assert.equal(await store.dropPendingPhoto(id('v'), AGENT), true);
      assert.deepEqual(await state(), before);
      assert.equal(await store.dropPendingPhoto(id('v'), AGENT), false);
      assert.equal(await store.dropPendingPhoto(id('k'), AGENT), false);
      assert.equal(await store.dropPendingPhoto(id('t'), AGENT), false);
      assert.equal(await store.dropPendingPhoto(id('u'), AGENT), false);
      assert.deepEqual(await state(), before);
      assert.equal((await record(id('k'))).e, id('a'));
      assert.equal(await bytesAt('diary:photo-trash-bytes'), 8);
    });

    test('the purge forgets stale photos only, even one claimed after it listed them', async () => {
      await initWithAgent();
      const now = Date.now();
      await store.addPendingPhoto(id('s'), photo(1, now - 2 * HOUR), AGENT); // stale upload
      await store.addPendingPhoto(id('f'), photo(2, now), AGENT); // fresh upload
      await store.addPendingPhoto(id('k'), photo(4, now), AGENT); // to be kept by an entry
      await store.addPendingPhoto(id('t'), photo(8, now), AGENT); // trashed long ago
      await store.addPendingPhoto(id('r'), photo(16, now), AGENT); // trashed today
      await store.addEntry(id('a'), 1_000, sealed('a'), [id('k')]);
      await store.addEntry(id('b'), 2_000, sealed('b'), [id('t')]);
      await store.addEntry(id('c'), 3_000, sealed('c'), [id('r')]);
      await store.deleteEntry(id('b'));
      await store.deleteEntry(id('c'));
      await local.raw.send([
        'ZADD',
        'diary:photo-trash',
        String(now - 31 * 24 * HOUR),
        id('t'),
      ]);

      assert.deepEqual(await store.stalePhotos(now, 100, { trash: false }), [id('s')]);
      const stale = await store.stalePhotos(now, 100, { trash: true });
      assert.deepEqual(stale.sort(), [id('s'), id('t')].sort());
      // Fresh, claimed and recently trashed photos are left alone even if named.
      assert.equal(
        await store.purgePhotos([...stale, id('f'), id('k'), id('r')], now),
        2
      );
      assert.equal(await local.raw.send(['HEXISTS', 'diary:photos', id('s')]), 0);
      assert.equal(await local.raw.send(['HEXISTS', 'diary:photos', id('t')]), 0);
      assert.equal(await bytesAt('diary:photo-bytes'), 2 + 4);
      assert.equal(await bytesAt('diary:photo-trash-bytes'), 16);
      assert.deepEqual(await store.stalePhotos(now, 100, { trash: true }), []);
      const out = await store.exportAll();
      assert.deepEqual(
        out.photos.map((p) => [p.id, p.e]).sort(),
        [
          [id('f'), null],
          [id('k'), id('a')],
          [id('r'), id('c')],
        ].sort()
      );
    });

    test('a video part keeps its kind through claim, drop, trash and purge, bytes exact', async () => {
      await initWithAgent();
      const now = Date.now();
      for (const [c, b] of [
        ['p', 100],
        ['q', 200],
        ['d', 400],
      ] as const) {
        const part = { b, t: 'video/mp4' as const, w: 0, h: 0, at: now, k: 'v' as const };
        assert.equal(await store.addPendingPhoto(id(c), part, AGENT), 'added');
      }
      // `k` goes last, so the scripts still see `{"v":1,"e":null` and `"b":`.
      assert.equal(
        await local.raw.send(['HGET', 'diary:photos', id('p')]),
        `{"v":1,"e":null,"b":100,"t":"video/mp4","w":0,"h":0,"at":${now},"k":"v"}`
      );
      assert.equal(await bytesAt('diary:photo-bytes'), 700);

      // Dropped: gone in full, its bytes and budget with it.
      assert.equal(await store.dropPendingPhoto(id('d'), AGENT), true);
      assert.equal(await local.raw.send(['HEXISTS', 'diary:photos', id('d')]), 0);
      assert.equal(await bytesAt('diary:photo-bytes'), 300);
      assert.deepEqual(
        (
          (await local.raw.send([
            'ZRANGE',
            `diary:photo-budget:${AGENT}`,
            '0',
            '-1',
          ])) as string[]
        ).sort(),
        [`${id('p')}:100`, `${id('q')}:200`]
      );

      // Claimed, in order: `e` set, `k` kept.
      assert.equal(
        await store.addEntry(id('a'), 1_000, sealed('a'), [id('q'), id('p')]),
        'added'
      );
      assert.equal(
        await local.raw.send(['HGET', 'diary:photos', id('p')]),
        `{"v":1,"e":"${id('a')}","b":100,"t":"video/mp4","w":0,"h":0,"at":${now},"k":"v"}`
      );
      assert.equal((await store.livePhoto(id('q')))?.k, 'v');
      assert.equal(
        await local.raw.send(['HGET', 'diary:entry-photos', id('a')]),
        `${id('q')} ${id('p')}`
      );

      // Trashed: both parts' bytes move from the cap to the trash.
      assert.equal(await store.deleteEntry(id('a')), true);
      assert.equal(await bytesAt('diary:photo-bytes'), 0);
      assert.equal(await bytesAt('diary:photo-trash-bytes'), 300);
      assert.equal((await record(id('p'))).k, 'v');

      // Purged 31 days on: forgotten, the trash count back to 0.
      const longAgo = String(now - 31 * 24 * HOUR);
      await local.raw.send([
        'ZADD',
        'diary:photo-trash',
        longAgo,
        id('p'),
        longAgo,
        id('q'),
      ]);
      const stale = await store.stalePhotos(now, 100, { trash: true });
      assert.deepEqual(stale.sort(), [id('p'), id('q')].sort());
      assert.equal(await store.purgePhotos(stale, now), 2);
      assert.equal(await local.raw.send(['HLEN', 'diary:photos']), 0);
      assert.equal(await bytesAt('diary:photo-bytes'), 0);
      assert.equal(await bytesAt('diary:photo-trash-bytes'), 0);
    });

    test('the room is the bytes counted toward the 100 GiB cap', async () => {
      assert.deepEqual(await store.photoRoom(), { used: 0, max: 100 * 1024 ** 3 });
      await initWithAgent();
      await store.addPendingPhoto(id('p'), photo(123), AGENT);
      assert.deepEqual(await store.photoRoom(), { used: 123, max: 100 * 1024 ** 3 });
    });

    test('liveFiles keeps the claimed files only, in order, as livePhoto does', async () => {
      assert.deepEqual(await store.liveFiles([]), []);
      assert.deepEqual(await store.liveFiles([id('u')]), []);
      await initWithAgent();
      for (const p of ['p', 'q', 'r', 's']) {
        await store.addPendingPhoto(id(p), photo(10), AGENT);
      }
      await store.addEntry(id('a'), 1_000, sealed('a'), [id('q'), id('p')]);
      await store.addEntry(id('b'), 2_000, sealed('b'), [id('r')]);
      assert.equal(await store.deleteEntry(id('b')), true);
      // A record that no longer parses counts as gone.
      await local.raw.send(['HSET', 'diary:photos', id('x'), '{"v":9}']);

      // p, q live; r trashed; s pending; u unknown; x unreadable.
      const asked = [id('s'), id('q'), id('u'), id('r'), id('p'), id('x')];
      assert.deepEqual(await store.liveFiles(asked), [id('q'), id('p')]);
      for (const one of asked) {
        assert.equal(
          (await store.liveFiles([one])).length,
          (await store.livePhoto(one)) ? 1 : 0,
          one
        );
      }
    });

    test('pendingUploads gives this uploader’s waiting files in order, null for any other id', async () => {
      assert.deepEqual(await store.pendingUploads([], AGENT), []);
      assert.deepEqual(await store.pendingUploads([id('u')], AGENT), [null]);
      await initWithAgent();
      const now = Date.now();
      const part = (b: number, at = now) => ({
        b,
        t: 'video/mp4' as const,
        w: 0,
        h: 0,
        at,
        k: 'v' as const,
      });
      await store.addPendingPhoto(id('p'), part(10), AGENT);
      await store.addPendingPhoto(id('q'), part(20), AGENT);
      await store.addPendingPhoto(id('k'), part(30), AGENT); // claimed by an entry
      await store.addPendingPhoto(id('o'), part(40, now - HOUR - 1_000), AGENT); // expired
      await store.addPendingPhoto(id('w'), part(50), store.OWNER_UPLOADER);
      await store.addEntry(id('a'), 1_000, sealed('a'), [id('k')]);
      await local.raw.send(['HSET', 'diary:photos', id('x'), '{"v":9}']);

      const asked = ['q', 'u', 'k', 'o', 'w', 'x', 'p'].map(id);
      assert.deepEqual(await store.pendingUploads(asked, AGENT), [
        { v: 1, e: null, ...part(20) },
        null,
        null,
        null,
        null,
        null,
        { v: 1, e: null, ...part(10) },
      ]);
      // A connection that stored nothing holds none of them.
      assert.deepEqual(await store.pendingUploads([id('p')], b64(16, 'z')), [null]);
      assert.deepEqual(await store.pendingUploads([id('w')], store.OWNER_UPLOADER), [
        { v: 1, e: null, ...part(50) },
      ]);
    });

    test('fileSizes gives each record’s bytes in order, null for an unknown or unreadable one', async () => {
      assert.deepEqual(await store.fileSizes([]), []);
      assert.deepEqual(await store.fileSizes([id('u')]), [null]);
      await initWithAgent();
      await store.addPendingPhoto(id('p'), photo(10), AGENT);
      await store.addPendingPhoto(id('q'), photo(25), AGENT);
      await store.addEntry(id('a'), 1_000, sealed('a'), [id('q')]);
      await local.raw.send(['HSET', 'diary:photos', id('x'), '{"v":9}']);

      assert.deepEqual(await store.fileSizes([id('q'), id('u'), id('p'), id('x')]), [
        25,
        null,
        10,
        null,
      ]);
    });
  }
);
