// GET /api/dashboard/analytics/live: the "right now" card's refresh. It checks
// the session before anything else, answers fixed error texts, and never lets
// the key or a visitor id out. PostHog is a mocked fetch; the Keystatic reader
// is tests/fakes/reader.ts.
import { afterEach, beforeEach, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { stub } from '@/tests/alias-hook.mjs';
import { content } from '@/tests/fakes/reader';
import { session } from '@/tests/fakes/analytics-session';

stub('@/lib/reader', '@/tests/fakes/reader');
stub('@/lib/dashboard/session', '@/tests/fakes/analytics-session');
// Dynamic, not static: the stubs have to be in place before the route loads.
const { GET } = await import('@/app/api/dashboard/analytics/live/route');

const KEY = 'phx_live_route_test';

const URL_BASE = 'https://admin.example.com/api/dashboard/analytics/live';
const get = (search = '') => GET(new Request(`${URL_BASE}${search}`));

/** Answers every query with `rows`, or with a 500 when `rows` is null. */
function mockPostHog(
  t: TestContext,
  rows: unknown[][] | null,
  values: unknown[] = []
): string[] {
  const asked: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const { query } = JSON.parse(String(init.body));
    asked.push(query.query as string);
    values.push(query.values);
    return rows
      ? Response.json({ results: rows })
      : new Response('boom', { status: 500 });
  });
  return asked;
}

beforeEach(() => {
  session.signedIn = true;
  session.checked = [];
  content.posts = [
    {
      slug: 'hello',
      entry: {
        title: 'Hello there',
        publishedAt: '2026-11-01',
        draft: false,
        content: async () => [],
      },
    },
  ];
  content.daily = [];
});

afterEach(() => {
  delete process.env.POSTHOG_PERSONAL_API_KEY;
  delete process.env.POSTHOG_PROJECT_ID;
});

function connect() {
  process.env.POSTHOG_PERSONAL_API_KEY = KEY;
  process.env.POSTHOG_PROJECT_ID = '777';
}

test('signed out, the route answers 401 and asks PostHog nothing', async (t) => {
  connect();
  const asked = mockPostHog(t, [[0, 'visitor-a', '/']]);
  session.signedIn = false;
  for (const search of ['', '?me=1']) {
    session.checked = [];
    const res = await get(search);
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: 'unauthorized' });
    assert.deepEqual(session.checked, ['hasDashboardSession']);
  }
  assert.deepEqual(asked, []);
});

test('readers only, by the label stored at the visit; V’s own too when `me=1` asks for them', async (t) => {
  connect();
  const values: unknown[] = [];
  const asked = mockPostHog(t, [], values);
  assert.equal((await get()).status, 200);
  assert.equal((await get('?me=1')).status, 200);
  assert.equal((await get('?me=yes')).status, 200);
  assert.equal(asked.length, 3);
  assert.match(asked[0], /person\.properties\.visitor_kind IN \('reader'\)\)/);
  assert.match(asked[1], /person\.properties\.visitor_kind IN \('reader', 'you'\)\)/);
  assert.equal(asked[2], asked[0]);
  for (const sql of asked) assert.doesNotMatch(sql, /visitor_mine|automated/);
  assert.deepEqual(values, [{}, {}, {}]);
});

test('each refresh asks PostHog again: the last 30 minutes are never cached', async (t) => {
  connect();
  const asked = mockPostHog(t, [[0, 'visitor-a', '/']]);
  await get();
  await get();
  assert.equal(asked.length, 2);
});

test('without a PostHog key the route answers 503 and asks nothing', async (t) => {
  const asked = mockPostHog(t, [[0, 'visitor-a', '/']]);
  const res = await get();
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: 'analytics not connected' });
  assert.deepEqual(asked, []);
});

test('two people answer as counts and page titles, never as visitor ids', async (t) => {
  connect();
  mockPostHog(t, [
    [0, 'visitor-aaa', '/blog/hello'],
    [3, 'visitor-bbb', '/blog/hello'],
    [12, 'visitor-aaa', '/'],
  ]);
  const res = await get();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const body = await res.text();
  const live = JSON.parse(body);
  assert.equal(live.people, 2);
  assert.equal(live.perMinute.length, 30);
  assert.equal(live.pages[0].label, 'Hello there');
  assert.equal(live.pages[0].people, 2);
  assert.ok(!body.includes('visitor-'), body);
});

test('a PostHog failure is a 502 whose body and log line leave out the key', async (t) => {
  connect();
  mockPostHog(t, null);
  const logged: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => {
    logged.push(args.map(String).join(' '));
  });
  const res = await get();
  assert.equal(res.status, 502);
  const body = await res.text();
  assert.deepEqual(JSON.parse(body), { error: 'PostHog did not answer' });
  assert.ok(!body.includes(KEY));
  assert.deepEqual(logged, [
    'analytics: live failed (PostHogQueryError: PostHog query failed with HTTP 500)',
  ]);
});
