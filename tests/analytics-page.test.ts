// The analytics page at /dashboard/analytics: without a PostHog key it says so
// and asks nothing; with one, each card either shows its numbers or its own
// "try again" line when its query fails, without taking the page down.
// PostHog is a mocked fetch; the Keystatic reader is tests/fakes/reader.ts.
import { afterEach, beforeEach, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { stub } from '@/tests/alias-hook.mjs';
import { content } from '@/tests/fakes/reader';
import { session } from '@/tests/fakes/analytics-session';
import {
  flowSql,
  liveSql,
  newReturningSql,
  pagesSql,
  placesSql,
  problemsSql,
  readDepthSql,
  sourcesSql,
  techSql,
  totalsSql,
  trendSql,
  visitsSql,
} from '@/lib/posthog/query';
import type { AnalyticsRange } from '@/lib/validation';

stub('@/lib/reader', '@/tests/fakes/reader');
stub('@/lib/dashboard/session', '@/tests/fakes/analytics-session');
// Dynamic, not static: the stubs have to be in place before the page loads.
const { default: AnalyticsPage } = await import('@/app/dashboard/analytics/page');

const NOT_CONNECTED = 'analytics isn’t connected yet';
const SECTION_ERROR = 'PostHog didn’t answer, try again in a minute.';

async function render(range?: string | string[]): Promise<string> {
  const page = await AnalyticsPage({ searchParams: Promise.resolve({ range }) });
  return renderToStaticMarkup(page);
}

/** The words a person reads: tags dropped. */
function textOf(html: string): string {
  return html.replace(/<[^>]+>/g, '');
}

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/** Answers each query by its SQL; a missing entry is a 500. */
function mockPostHog(t: TestContext, answers: Map<string, unknown[][]>): string[] {
  const asked: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const sql = JSON.parse(String(init.body)).query.query as string;
    asked.push(sql);
    const rows = answers.get(sql);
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
  content.daily = [
    { slug: 'd1', entry: { date: '2026-12-02', draft: false, content: async () => [] } },
  ];
});

afterEach(() => {
  delete process.env.POSTHOG_PERSONAL_API_KEY;
  delete process.env.POSTHOG_PROJECT_ID;
});

function connect() {
  process.env.POSTHOG_PERSONAL_API_KEY = 'phx_page_test';
  process.env.POSTHOG_PROJECT_ID = '777';
}

test('the page checks the session itself and asks PostHog nothing without one', async (t) => {
  connect();
  const asked = mockPostHog(t, new Map());
  session.signedIn = false;
  await assert.rejects(render(), /redirect to sign-in/);
  assert.deepEqual(session.checked, ['/dashboard/analytics']);
  assert.deepEqual(asked, []);
});

test('without a PostHog key the page says analytics is not connected and asks nothing', async (t) => {
  const asked = mockPostHog(t, new Map());
  const html = await render();
  assert.ok(html.includes(NOT_CONNECTED));
  assert.ok(!html.includes(SECTION_ERROR));
  assert.deepEqual(asked, []);
});

const CARDS = [
  'people who visited',
  'right now',
  'where they came from',
  'what they read',
  'what they used',
  'where they are',
  'new and returning',
  'how they moved through the site',
  'problems readers hit',
];

/** Every query the page asks for one range. */
function everySql(range: AnalyticsRange): string[] {
  return [
    totalsSql(range),
    trendSql(range),
    visitsSql(range),
    pagesSql(range),
    readDepthSql(range),
    sourcesSql(range),
    placesSql(range),
    techSql(range),
    newReturningSql(range),
    flowSql(range),
    problemsSql(range),
    liveSql(),
  ];
}

test('every card shows its own error line when PostHog fails, and never the key', async (t) => {
  connect();
  mockPostHog(t, new Map());
  const html = await render('30d');
  assert.ok(!html.includes(NOT_CONNECTED));
  for (const heading of CARDS) assert.ok(html.includes(heading), heading);
  assert.equal(count(html, SECTION_ERROR), 9);
  assert.ok(!html.includes('phx_page_test'));
});

test('cards show their numbers; one failed query costs only its card', async (t) => {
  connect();
  const asked = mockPostHog(
    t,
    new Map<string, unknown[][]>([
      [totalsSql('7d'), [[15, 40, 10, 22]]],
      [
        trendSql('7d'),
        [
          [0, 5, 4, 8, '2026-12-05', 14],
          [1, 5, 6, 12, '2026-12-05', 14],
        ],
      ],
      [visitsSql('7d'), [[1, 5, 7, 700, '2026-12-05', 14]]],
      [
        pagesSql('7d'),
        [
          ['/blog/hello', 9],
          ['/daily/d1', 4],
          ['/gone', 1],
        ],
      ],
      [readDepthSql('7d'), [['/blog/hello', 0.72]]],
      [
        sourcesSql('7d'),
        [
          ['Direct', '$direct', 8],
          ['Referral', 'news.ycombinator.com', 3],
        ],
      ],
      [placesSql('7d'), [['IN', 'India', 'New Delhi', 11]]],
      [
        techSql('7d'),
        [
          ['Mobile', 'Mobile Safari', 'iOS', 3],
          ['Desktop', 'Chrome', 'Mac OS X', 1],
        ],
      ],
      [newReturningSql('7d'), [[12, 3]]],
      [flowSql('7d'), [['$direct', '/blog/hello', null, null, 6]]],
      [liveSql(), [[0, 'visitor-a', '/blog/hello']]],
      // problemsSql('7d') is left out: PostHog answers 500 for it.
    ])
  );
  const html = await render(['bogus']);
  const text = textOf(html);
  assert.ok(asked.includes(problemsSql('7d')));
  assert.equal(count(html, SECTION_ERROR), 1);
  assert.ok(text.includes('15'));
  assert.ok(text.includes('50%'));
  assert.ok(text.includes('50% more than the 7 days before'));
  assert.ok(text.includes('Hello there'));
  assert.ok(text.includes('read 72%'));
  assert.ok(text.includes('daily, Dec 2, 2026'));
  assert.ok(text.includes('/gone'));
  assert.ok(text.includes('direct or apps'));
  assert.ok(text.includes('news.ycombinator.com'));
  assert.ok(html.includes('<title>India: 11</title>'));
  assert.ok(html.includes('phone 75%'));
  assert.ok(text.includes('direct → Hello there → left'));
  assert.ok(!html.includes('visitor-a'));
  assert.ok(html.includes('href="https://us.posthog.com/project/777/web"'));
});

test('a forged path from a visitor is only ever shown as text', async (t) => {
  connect();
  const forged = '<img src=x onerror=alert(1)>';
  mockPostHog(
    t,
    new Map<string, unknown[][]>([
      [pagesSql('7d'), [[forged, 2]]],
      [flowSql('7d'), [['$direct', forged, null, null, 2]]],
      [liveSql(), [[0, 'visitor-a', forged]]],
      [placesSql('7d'), [['IN', forged, forged, 2]]],
      [sourcesSql('7d'), [['Referral', forged, 2]]],
    ])
  );
  const html = await render();
  assert.ok(!html.includes('<img'), 'a raw tag reached the page');
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
});

test('an unknown range asks only 7-day windows; today asks from midnight', async (t) => {
  connect();
  const asked = mockPostHog(t, new Map());
  await render('bogus');
  assert.ok(asked.length > 0);
  const week = new Set(everySql('7d'));
  for (const sql of asked) assert.ok(week.has(sql), sql);

  const today = mockPostHog(t, new Map());
  await render('today');
  assert.ok(today.some((sql) => sql.includes('toStartOfDay(now())')));
  const day = new Set(everySql('today'));
  for (const sql of today) assert.ok(day.has(sql), sql);
});
