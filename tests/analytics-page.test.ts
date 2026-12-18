// The analytics page at /dashboard/analytics: without a PostHog key it says so
// and asks nothing; with one, each section either reads in plain words or shows
// its own "try again" line when its query fails, without taking the page down.
// PostHog is a mocked fetch; the Keystatic reader is tests/fakes/reader.ts.
import { afterEach, beforeEach, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { stub } from '@/tests/alias-hook.mjs';
import { content } from '@/tests/fakes/reader';
import { session } from '@/tests/fakes/analytics-session';
import {
  countriesSql,
  devicesSql,
  pagesSql,
  perDaySql,
  problemsSql,
  readDepthSql,
  sourcesSql,
  totalsSql,
} from '@/lib/posthog/query';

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

test('every section shows its own error line when PostHog fails', async (t) => {
  connect();
  mockPostHog(t, new Map());
  const html = await render('30d');
  assert.ok(!html.includes(NOT_CONNECTED));
  for (const heading of [
    'people who visited',
    'what they read',
    'where they came from',
    'where they are',
    'what they used',
    'problems readers hit',
  ]) {
    assert.ok(html.includes(heading), heading);
  }
  // Totals, visitors per day, pages, sources, countries, devices, problems.
  assert.equal(count(html, SECTION_ERROR), 7);
  assert.ok(!html.includes('phx_page_test'));
});

test('sections read in plain words; one failed query costs only its section', async (t) => {
  connect();
  const asked = mockPostHog(
    t,
    new Map<string, unknown[][]>([
      [totalsSql(7), [[15, 40, 10, 22]]],
      [
        perDaySql(7),
        [
          ['2026-12-01', 3, '2026-12-05'],
          ['2026-12-03', 6, '2026-12-05'],
        ],
      ],
      [
        pagesSql(7),
        [
          ['/blog/hello', 9],
          ['/daily/d1', 4],
          ['/gone', 1],
        ],
      ],
      [readDepthSql(7), [['/blog/hello', 0.72]]],
      [
        sourcesSql(7),
        [
          ['$direct', 8],
          ['news.ycombinator.com', 3],
        ],
      ],
      [countriesSql(7), [['India', 11]]],
      [
        devicesSql(7),
        [
          ['Mobile', 3],
          ['Desktop', 1],
        ],
      ],
      // problemsSql(7) is left out: PostHog answers 500 for it.
    ])
  );
  const html = await render(['bogus']);
  const text = textOf(html);
  assert.ok(asked.includes(problemsSql(7)));
  assert.equal(count(html, SECTION_ERROR), 1);
  assert.ok(text.includes('15 people visited in the last 7 days and opened 40 pages'));
  assert.ok(text.includes('that’s 50% more than the 7 days before.'));
  // The strip runs the whole week up to today, not just the days with visits.
  assert.ok(
    html.includes(
      'people per day from Nov 28 to Dec 5; the busiest day was Dec 3 with 6 people'
    ),
    html
  );
  assert.ok(html.includes('Hello there'));
  assert.ok(html.includes('read 72% on average'));
  assert.ok(html.includes('daily, December 2, 2026'));
  assert.ok(html.includes('/gone'));
  assert.ok(html.includes('direct or apps'));
  assert.ok(html.includes('news.ycombinator.com'));
  assert.ok(html.includes('India'));
  assert.ok(html.includes('phone 75%'));
  assert.ok(html.includes('computer 25%'));
  assert.ok(html.includes('href="https://us.posthog.com/project/777/web"'));
});

test('an unknown range falls back to the last 7 days', async (t) => {
  connect();
  const asked = mockPostHog(t, new Map());
  await render('1y');
  assert.ok(asked.length > 0);
  for (const sql of asked) assert.match(sql, /INTERVAL (7|14) DAY/);
});
