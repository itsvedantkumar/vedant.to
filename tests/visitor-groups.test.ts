// lib/visitors/groups.ts: the four groups saved to PostHog one way, for its
// cohorts. PostHog's batch endpoint is a stubbed fetch; ids are invented, and
// each case uses its own so the module's memory of what was sent stays apart.
import { afterEach, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { stub } from '@/tests/alias-hook.mjs';
import type { Visitor, Visitors } from '@/lib/visitors/read';

stub('@/lib/redis', '@/tests/fakes/redis');

// Dynamic: the stub has to be in place before lib/posthog/capture loads.
const { saveGroups } = await import('@/lib/visitors/groups');

const TOKEN = 'phc_groups_test_token';

afterEach(() => {
  delete process.env.NEXT_PUBLIC_POSTHOG_KEY;
});

type Sent = { distinct_id: string; $set: Record<string, string> };

function mockFetch(t: TestContext, ok = true): Sent[][] {
  const calls: Sent[][] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { batch: { properties: Sent }[] };
    calls.push(
      body.batch.map(({ properties }) => ({
        distinct_id: properties.distinct_id,
        $set: properties.$set,
      }))
    );
    return ok ? Response.json({ status: 'Ok' }) : new Response('no', { status: 503 });
  });
  return calls;
}

/** Only the four groups and what PostHog holds of them are read. */
function visitor(
  id: string,
  groups: Partial<Visitor['groups']> = {},
  computed: Partial<Pick<Visitor, 'loyalty' | 'reads' | 'depth' | 'source'>> = {}
): Visitor {
  return {
    id,
    loyalty: 'came-back',
    reads: 'notes',
    depth: 'part',
    source: 'search',
    ...computed,
    groups: { loyalty: null, reads: null, depth: null, source: null, ...groups },
  } as unknown as Visitor;
}

const readOf = (visitors: Visitor[]): Visitors => ({
  now: '2026-12-19T12:00:00.000000+05:30',
  today: '2026-12-19',
  hourNow: 12,
  visitors,
  serverSince: null,
});

test('only the keys that differ from what PostHog holds are sent', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  const calls = mockFetch(t);
  const read = readOf([
    visitor('g1-new'),
    visitor('g1-part', { loyalty: 'came-back', reads: 'notes' }),
    visitor('g1-right', {
      loyalty: 'came-back',
      reads: 'notes',
      depth: 'part',
      source: 'search',
    }),
    // Saved empty before: '' is a value, not "never saved".
    visitor('g1-empty', {
      loyalty: 'came-back',
      reads: '',
      depth: 'part',
      source: 'search',
    }),
  ]);
  assert.equal(await saveGroups(read), true);
  assert.deepEqual(calls, [
    [
      {
        distinct_id: 'g1-new',
        $set: {
          visitor_loyalty: 'came-back',
          visitor_reads: 'notes',
          visitor_depth: 'part',
          visitor_source: 'search',
        },
      },
      {
        distinct_id: 'g1-part',
        $set: { visitor_depth: 'part', visitor_source: 'search' },
      },
      { distinct_id: 'g1-empty', $set: { visitor_reads: 'notes' } },
    ],
  ]);
});

test('nothing to change: no request, and that counts as saved', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  const calls = mockFetch(t);
  const right = visitor('g2-right', {
    loyalty: 'came-back',
    reads: 'notes',
    depth: 'part',
    source: 'search',
  });
  assert.equal(await saveGroups(readOf([right])), true);
  assert.equal(calls.length, 0);
});

test('the same change is not sent again before PostHog holds it; a new one is', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  const calls = mockFetch(t);
  const read = readOf([visitor('g3-a'), visitor('g3-b', { loyalty: 'came-back' })]);
  assert.equal(await saveGroups(read), true);
  // A reload inside PostHog's ingestion delay: it still holds the old groups.
  assert.equal(await saveGroups(read), true);
  assert.equal(calls.length, 1);

  const later = readOf([visitor('g3-a', {}, { loyalty: 'regular' }), visitor('g3-b')]);
  assert.equal(await saveGroups(later), true);
  assert.equal(calls.length, 2);
  assert.deepEqual(
    calls[1].map((u) => [u.distinct_id, u.$set.visitor_loyalty]),
    [
      ['g3-a', 'regular'],
      ['g3-b', 'came-back'],
    ]
  );
});

test('at most 500 visitors a load, newest first; the rest go on the next', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  const calls = mockFetch(t);
  const ids = Array.from({ length: 501 }, (_, i) => `g4-${String(i).padStart(3, '0')}`);
  const read = readOf(ids.map((id) => visitor(id)));
  assert.equal(await saveGroups(read), true);
  assert.equal(calls[0].length, 500);
  assert.deepEqual(
    calls[0].map((u) => u.distinct_id),
    ids.slice(0, 500)
  );
  assert.equal(await saveGroups(read), true);
  assert.deepEqual(
    calls[1].map((u) => u.distinct_id),
    ['g4-500']
  );
});

test('a failed send is reported, not thrown, and tried again next load', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  t.mock.method(console, 'error', () => {});
  const failing = mockFetch(t, false);
  const read = readOf([visitor('g5-a')]);
  assert.equal(await saveGroups(read), false);
  assert.equal(failing.length, 1);
  t.mock.restoreAll();

  const calls = mockFetch(t);
  assert.equal(await saveGroups(read), true);
  assert.equal(calls.length, 1);
});

test('no token: nothing sent, reported as not saved', async (t) => {
  const calls = mockFetch(t);
  assert.equal(await saveGroups(readOf([visitor('g6-a')])), false);
  assert.equal(calls.length, 0);
});

test('writes only the four groups, never the visit’s labels', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  const calls = mockFetch(t);
  await saveGroups(readOf([visitor('g7-a')]));
  for (const key of Object.keys(calls[0][0].$set)) {
    assert.match(key, /^visitor_(loyalty|reads|depth|source)$/);
  }
});
