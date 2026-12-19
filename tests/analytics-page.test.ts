// The analytics page at /dashboard/analytics: without a PostHog key it says so
// and asks nothing; with one, the heading and range picker come at once and
// each card streams in, either with its numbers or its own "try again" line
// when its query fails, without taking the page down. The owner's own visitors
// and automated ones are left out unless `?me=1` brings the owner's back.
// PostHog and proxycheck are a mocked fetch; the Keystatic reader is
// tests/fakes/reader.ts. Fixtures use invented public addresses only
// (documentation ranges are refused as not public).
import { afterEach, beforeEach, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { renderToReadableStream } from 'react-dom/server';
import { prerender } from 'react-dom/static';
import { stub } from '@/tests/alias-hook.mjs';
import { content } from '@/tests/fakes/reader';
import { session } from '@/tests/fakes/analytics-session';
import { request } from '@/tests/fakes/next-headers';
import { setRedis } from '@/tests/fakes/redis';
import { VisitorRedis } from '@/tests/helpers/fake-visitor-redis';
import {
  flowSql,
  liveSql,
  pagesSql,
  problemsSql,
  readDepthSql,
  sourcesSql,
  totalsSql,
  trendSql,
  visitsSql,
  type Audience,
} from '@/lib/posthog/query';
import {
  CHROME_SQL,
  arrivalsSql,
  linksSql,
  profilesSql,
  readingSql,
  seenSql,
} from '@/lib/visitors/query';
import type { AnalyticsRange } from '@/lib/validation';

stub('@/lib/reader', '@/tests/fakes/reader');
stub('@/lib/dashboard/session', '@/tests/fakes/analytics-session');
stub('@/lib/redis', '@/tests/fakes/redis');
stub('next/headers', '@/tests/fakes/next-headers');
// Dynamic, not static: the stubs have to be in place before the page loads.
const { default: AnalyticsPage } = await import('@/app/dashboard/analytics/page');

const NOT_CONNECTED = 'analytics isn’t connected yet';
const SECTION_ERROR = 'PostHog didn’t answer, try again in a minute.';
const NOW = '2026-12-19T12:00:00.000000+05:30';

/** The page once every card has landed, as the owner reads it when it is done. */
async function render(range?: string | string[], me?: string): Promise<string> {
  const page = await AnalyticsPage({ searchParams: Promise.resolve({ range, me }) });
  const { prelude } = await prerender(page);
  return new Response(prelude).text();
}

/** The words a person reads: tags dropped, the page's entities decoded. */
function textOf(html: string): string {
  return html.replace(/<[^>]+>/g, '').replaceAll('&amp;', '&');
}

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

type Calls = {
  /** Every HogQL text asked, in order. */
  sql: string[];
  /** The `values` each HogQL text was asked with (the last time). */
  values: Map<string, unknown>;
  /** Addresses asked of proxycheck. */
  lookups: string[];
  /** Label batches sent to PostHog's capture API. */
  batches: unknown[];
};

/**
 * Answers each HogQL query by its SQL (a missing entry is a 500) and each
 * proxycheck lookup from `nets` (an address missing there goes unanswered).
 */
function mockPostHog(
  t: TestContext,
  answers: Map<string, unknown[][]>,
  nets: Record<string, unknown> = {}
): Calls {
  const calls: Calls = { sql: [], values: new Map(), lookups: [], batches: [] };
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === 'us.i.posthog.com') {
      assert.equal(url.pathname, '/batch/');
      calls.batches.push(JSON.parse(String(init.body)));
      return new Response(null, { status: 200 });
    }
    if (url.hostname === 'proxycheck.io') {
      const ips = (new URLSearchParams(String(init.body)).get('ips') ?? '').split(',');
      calls.lookups.push(...ips);
      return Response.json({
        status: 'ok',
        ...Object.fromEntries(ips.filter((ip) => nets[ip]).map((ip) => [ip, nets[ip]])),
      });
    }
    const { query } = JSON.parse(String(init.body));
    calls.sql.push(query.query);
    calls.values.set(query.query, query.values);
    const rows = answers.get(query.query);
    return rows
      ? Response.json({ results: rows })
      : new Response('boom', { status: 500 });
  });
  return calls;
}

/**
 * Wraps a mocked fetch so the problems query answers 7 page errors with
 * nobody pending and 4 with ids pending; every other request goes to `inner`.
 */
function wrapProblems(inner: typeof fetch, problems: string) {
  return async (input: string, init: RequestInit) => {
    const res = await inner(input, init);
    if (new URL(String(input)).hostname !== 'us.posthog.com') return res;
    const { query } = JSON.parse(String(init.body));
    if (query.query !== problems) return res;
    const errors = query.values.pending.length === 0 ? 7 : 4;
    return Response.json({ results: [[errors, 0, 0]] });
  };
}

// --- the census's answers --------------------------------------------------------

const LINE = '1.1.1.10';
const MOBILE = '1.1.1.11';

function net(provider: string, type: string) {
  return {
    network: { asn: 'AS64500', provider, organisation: null, type },
    detections: { vpn: false, proxy: false, tor: false, hosting: false },
    operator: null,
  };
}

const NETS = {
  [LINE]: net('Example Broadband Ltd', 'Business'),
  [MOBILE]: net('Example Mobile', 'Wireless'),
};

type Seen = {
  id: string;
  last?: string;
  days?: number;
  clicks?: number;
  /** The script's page views; 0 with `server` above 0 is a reader who blocked it. */
  views?: number;
  /** Page views the server counted. */
  server?: number;
  traffic?: string;
  ip?: string | null;
  city?: string;
  radius?: number | null;
  deviceType?: string;
  os?: string;
  browser?: string;
  paths?: string[];
  /** The earliest server page view; by default 1 Nov when the server saw any. */
  serverFirst?: string;
};

/** One `seen` row in the query's column order (see `seenSql`). */
function seenRow(s: Seen): unknown[] {
  return [
    s.id,
    '2026-12-01T10:00:00.000000+05:30',
    s.last ?? '2026-12-18T10:00:00.000000+05:30',
    1,
    1,
    s.days ?? 1,
    s.views ?? 3,
    s.clicks ?? 2,
    s.ip ?? null,
    s.city ?? 'New Delhi',
    'Delhi',
    'IN',
    'India',
    'Asia/Kolkata',
    'Asia/Kolkata',
    s.deviceType ?? 'Desktop',
    null,
    s.os ?? 'Windows',
    '10',
    s.browser ?? 'Chrome',
    159,
    'en-IN',
    1920,
    1080,
    null,
    s.traffic ?? 'Regular',
    null,
    s.paths ?? ['/'],
    [],
    s.radius === undefined ? 20 : s.radius,
    s.server ?? 0,
    (s.views ?? 3) + (s.clicks ?? 2),
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    // The server saw the same pages the script did.
    s.server ? (s.paths ?? ['/']) : [],
    null,
    null,
    ['2026-12-18'],
    null,
    null,
    // The script sent nothing but its page views, leaves and clicks.
    0,
    // `minIf` over no server page view is the epoch.
    s.serverFirst ??
      (s.server ? '2026-11-01T10:00:00.000000+05:30' : '1970-01-01T05:30:00+05:30'),
    NOW,
  ];
}

/** One `profiles` row (see `profilesSql`): the owner flag, the stored kind, the fingerprint. */
function profileRow(
  id: string,
  owner: string | null,
  kind: string | null = null,
  fp: string | null = null
) {
  return [id, owner, kind, ...Array<null>(20).fill(null), fp, null, null, null];
}

/** Hours before NOW, as PostHog writes a timestamp. */
const ago = (hours: number) =>
  new Date(Date.parse(NOW) - hours * 3_600_000).toISOString().replace('Z', '+00:00');

/** Seven people, two owner's browsers and three automated visitors. */
const PEOPLE: Seen[] = [
  { id: 'p1', last: ago(1), days: 4, ip: LINE, paths: ['/', '/blog/hello'] },
  { id: 'p2', last: ago(2), days: 2, ip: LINE, paths: ['/daily/d1'] },
  {
    id: 'p3',
    last: ago(3),
    ip: LINE,
    deviceType: 'Mobile',
    os: 'iOS',
    browser: 'Mobile Safari',
  },
  { id: 'p4', last: ago(4), ip: MOBILE, deviceType: 'Mobile', os: 'Android' },
  { id: 'p5', last: ago(5) },
  { id: 'p6', last: ago(6), city: 'Mumbai' },
  { id: 'p7', last: ago(7) },
];
const OWNER: Seen = { id: 'owner-a', last: ago(0.5), os: 'Mac OS X' };
const OWNER_B: Seen = { id: 'owner-b', last: ago(0.6), os: 'Mac OS X' };
const BOTS: Seen[] = [
  { id: 'bot-new', clicks: 0, traffic: 'Automation' },
  { id: 'bot-old', clicks: 0, traffic: 'Automation' },
];

type Cast = {
  people?: Seen[];
  owners?: Seen[];
  bots?: Seen[];
  /** Browser fingerprints (`fp_id`) by visitor id. */
  fps?: Record<string, string>;
};

/** The census's four answers for a cast of visitors. */
function censusAnswers(
  range: AnalyticsRange,
  { people = PEOPLE, owners = [OWNER], bots = BOTS, fps = {} }: Cast = {}
): [string, unknown[][]][] {
  return [
    [seenSql(range), [...owners, ...people, ...bots].map(seenRow)],
    [
      profilesSql(),
      [
        ...owners.map((o) => profileRow(o.id, 'true')),
        // Already stored as automated: no need to leave it out by id.
        profileRow('bot-old', null, 'automated'),
        ...Object.entries(fps).map(([id, fp]) => profileRow(id, null, null, fp)),
      ],
    ],
    [readingSql(range), [['p1', '/blog/hello', 95, 0.95]]],
    [arrivalsSql(), [['p1', 'Organic Search', 'www.example.com', 300]]],
    [CHROME_SQL, [['2026-12-01', 159]]],
    [linksSql(range), []],
  ];
}

const leaveMine: Audience = { mine: false, pending: [] };
const keepMine: Audience = { mine: true, pending: [] };

/** The six cards' queries for a range and whether the owner's visitors count. */
function cardSql(range: AnalyticsRange, audience = leaveMine): string[] {
  return [
    totalsSql(range, audience),
    trendSql(range, audience),
    visitsSql(range, audience),
    pagesSql(range, audience),
    readDepthSql(range, audience),
    sourcesSql(range, audience),
    flowSql(range, audience),
    problemsSql(range, audience),
    liveSql(audience),
  ];
}

/** Every query the page asks for one range. */
function everySql(range: AnalyticsRange, audience = leaveMine): string[] {
  return [
    seenSql(range),
    profilesSql(),
    readingSql(range),
    arrivalsSql(),
    CHROME_SQL,
    linksSql(range),
    ...cardSql(range, audience),
  ];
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
  delete process.env.NEXT_PUBLIC_POSTHOG_KEY;
  request.headers = new Headers();
  setRedis(null);
});

function connect() {
  process.env.POSTHOG_PERSONAL_API_KEY = 'phx_page_test';
  process.env.POSTHOG_PROJECT_ID = '777';
}

test('the page checks the session itself and asks nothing without one', async (t) => {
  connect();
  const calls = mockPostHog(t, new Map(censusAnswers('7d')), NETS);
  session.signedIn = false;
  await assert.rejects(render('7d', '1'), /redirect to sign-in/);
  assert.deepEqual(session.checked, ['/dashboard/analytics']);
  assert.deepEqual(calls.sql, []);
  assert.deepEqual(calls.lookups, []);
});

test('a signed-in load records the owner’s address the platform saw, and a signed-out one does not', async (t) => {
  connect();
  const redis = new VisitorRedis();
  setRedis(redis);
  // The platform's own header; a client-sent x-forwarded-for is not trusted.
  request.headers = new Headers({
    'x-vercel-forwarded-for': '1.1.1.77',
    'x-forwarded-for': '1.0.0.9',
  });
  mockPostHog(t, new Map(censusAnswers('30d')), NETS);

  session.signedIn = false;
  await assert.rejects(render('30d'), /redirect to sign-in/);
  assert.equal(redis.sets.length, 0);

  session.signedIn = true;
  await render('30d');
  assert.deepEqual(
    redis.sets.filter((s) => s.key.startsWith('visitors:owner-ip:')),
    [{ key: 'visitors:owner-ip:1.1.1.77', ex: 400 * 86_400 }]
  );
});

test('a Redis failure while recording the owner’s address leaves the page as it is', async (t) => {
  connect();
  const redis = new VisitorRedis();
  redis.broken = true;
  setRedis(redis);
  const errors: string[] = [];
  t.mock.method(console, 'error', (line: string) => errors.push(line));
  request.headers = new Headers({ 'x-vercel-forwarded-for': '1.1.1.77' });
  mockPostHog(t, new Map(censusAnswers('30d')), NETS);
  const text = textOf(await render('30d'));
  assert.ok(text.includes('all 7 visitors →'));
  assert.ok(
    errors.includes('analytics: owner address not recorded (Error)'),
    errors.join('\n')
  );
  assert.ok(errors.every((line) => !line.includes('1.1.1.77')));
});

test('the census’s labels are saved to PostHog in one batch beside the cards', async (t) => {
  connect();
  process.env.NEXT_PUBLIC_POSTHOG_KEY = 'phc_page_test';
  const calls = mockPostHog(t, new Map(censusAnswers('30d')), NETS);
  await render('30d');
  assert.equal(calls.batches.length, 1);
  const { api_key, batch } = calls.batches[0] as {
    api_key: string;
    batch: { properties: { distinct_id: string; $set: Record<string, string> } }[];
  };
  assert.equal(api_key, 'phc_page_test');
  const bot = batch.find((b) => b.properties.distinct_id === 'bot-new');
  assert.deepEqual(bot?.properties.$set, {
    visitor_kind: 'automated',
    visitor_why: 'flagged by posthog',
    visitor_mine: '',
    visitor_loyalty: 'first-time',
    visitor_reads: 'home',
    visitor_depth: 'glance',
    visitor_source: 'other',
    visitor_script: 'ran',
  });
});

test('without a PostHog key the page says analytics is not connected and asks nothing', async (t) => {
  const calls = mockPostHog(t, new Map());
  const html = await render();
  assert.ok(html.includes(NOT_CONNECTED));
  assert.ok(!html.includes(SECTION_ERROR));
  assert.deepEqual(calls.sql, []);
});

const CARDS = [
  'people who visited',
  'right now',
  'how often they come',
  'what they come for',
  'how well they read',
  'what network they’re on',
  'latest visitors',
  'where they came from',
  'what they read',
  'what they used',
  'where they are',
  'how they moved through the site',
  'problems readers hit',
];

test('every card shows its own error line when PostHog fails, and never the key', async (t) => {
  connect();
  mockPostHog(t, new Map());
  const html = await render('30d');
  assert.ok(!html.includes(NOT_CONNECTED));
  for (const heading of CARDS) assert.ok(html.includes(heading), heading);
  assert.equal(count(html, SECTION_ERROR), CARDS.length);
  assert.ok(!html.includes('left out'));
  assert.ok(!html.includes('phx_page_test'));
});

test('a failed census leaves the six query cards working and fails the seven it feeds', async (t) => {
  connect();
  const calls = mockPostHog(
    t,
    new Map<string, unknown[][]>([
      // The census's `seen` query is left out: PostHog answers 500 for it.
      ...censusAnswers('30d').filter(([sql]) => sql !== seenSql('30d')),
      [totalsSql('30d', leaveMine), [[15, 40, 10, 22]]],
      [trendSql('30d', leaveMine), [[0, 5, 4, 8, '2026-12-05', 14]]],
      [visitsSql('30d', leaveMine), [[1, 5, 7, 700, '2026-12-05', 14]]],
      [pagesSql('30d', leaveMine), [['/blog/hello', 9]]],
      [sourcesSql('30d', leaveMine), [['Direct', '$direct', 8]]],
      [flowSql('30d', leaveMine), [['$direct', '/blog/hello', null, null, 6]]],
      [problemsSql('30d', leaveMine), [[1, 0, 0]]],
      [liveSql(leaveMine), [[0, 'visitor-a', '/blog/hello']]],
    ]),
    NETS
  );
  const html = await render('30d');
  const text = textOf(html);
  assert.equal(count(html, SECTION_ERROR), 7);
  assert.ok(text.includes('Hello there'));
  assert.ok(text.includes('direct or apps'));
  assert.ok(text.includes('direct → Hello there → left'));
  assert.ok(text.includes('times a page broke'));
  assert.ok(!text.includes('left out'));
  // Stored labels still leave people out; no ids are pending without a census.
  assert.deepEqual(calls.values.get(totalsSql('30d', leaveMine)), { pending: [] });
  assert.deepEqual(calls.lookups, []);
});

test('the left-out line in each of its shapes, and its switch', async (t) => {
  connect();
  const shapes: { cast: Cast; me?: string; line: string; link: string | null }[] = [
    {
      cast: {},
      line: 'left out: 1 visitor that was you · 2 automated',
      link: 'include mine',
    },
    {
      cast: {},
      me: '1',
      line: 'including 1 visitor that was you · left out: 2 automated',
      link: 'leave mine out',
    },
    {
      cast: { owners: [OWNER, OWNER_B] },
      line: 'left out: 2 visitors that were you · 2 automated',
      link: 'include mine',
    },
    {
      cast: { bots: [] },
      line: 'left out: 1 visitor that was you',
      link: 'include mine',
    },
    { cast: { owners: [] }, line: 'left out: 2 automated', link: null },
    { cast: { owners: [], bots: [] }, line: 'nothing left out.', link: null },
  ];
  for (const { cast, me, line, link } of shapes) {
    const answers = new Map(censusAnswers('30d', cast));
    mockPostHog(t, answers, NETS);
    const html = await render('30d', me);
    const text = textOf(html);
    assert.ok(text.includes(line), `${line} in ${text.slice(0, 300)}`);
    const switches = html.match(/<a [^>]*role="switch"[^>]*>[^<]*<\/a>/g) ?? [];
    if (link === null) {
      assert.deepEqual(switches, [], line);
      continue;
    }
    assert.equal(switches.length, 1, line);
    const [toggle] = switches;
    assert.ok(toggle.includes(`>${link}<`), toggle);
    assert.ok(toggle.includes(`aria-checked="${me === '1'}"`), toggle);
    const target =
      me === '1'
        ? '/dashboard/analytics?range=30d"'
        : '/dashboard/analytics?range=30d&amp;me=1"';
    assert.ok(toggle.includes(`href="${target}`), toggle);
  }
});

/** One card's words, from its heading to the end of its section. */
function cardText(html: string, title: string): string {
  const at = html.indexOf(`${title}</h2>`);
  assert.ok(at > 0, title);
  return textOf(html.slice(at, html.indexOf('</section>', at)));
}

test('the reconciliation line: what the server saw, what the script reported, who blocked it, each opening its list', async (t) => {
  connect();
  const people: Seen[] = [
    { id: 'p1', last: ago(1), server: 2 },
    // The server saw two pages; the script sent nothing.
    { id: 'p2', last: ago(2), server: 2, views: 0, clicks: 0 },
    { id: 'p3', last: ago(3) },
  ];
  const cast = { people, owners: [{ ...OWNER, server: 1 }] };
  mockPostHog(t, new Map(censusAnswers('30d', cast)), NETS);
  const html = await render('30d');
  const text = textOf(html);
  assert.ok(
    text.includes('server saw 2 readers · script reported 2 · 1 blocked it'),
    text.slice(0, 400)
  );
  // The server counted before the range began: the whole range compares.
  assert.doesNotMatch(text, /since \d+ [a-z]{3}/);
  // Under the range picker, before the first card.
  assert.ok(text.indexOf('server saw') < text.indexOf('how often they come'));
  for (const seen of ['server', 'script', 'blocked']) {
    assert.ok(
      html.includes(`href="/dashboard/analytics/visitors?range=30d&amp;seen=${seen}"`),
      seen
    );
  }

  // With the owner's visitors counted, the owner's server page view counts too.
  mockPostHog(t, new Map(censusAnswers('30d', cast)), NETS);
  const mine = await render('30d', '1');
  assert.ok(
    textOf(mine).includes('server saw 3 readers · script reported 3 · 1 blocked it')
  );
  assert.ok(
    mine.includes(
      'href="/dashboard/analytics/visitors?range=30d&amp;me=1&amp;seen=blocked"'
    )
  );
});

test('a range that starts before the server counted compares only readers since then, and says so', async (t) => {
  connect();
  // NOW is 19 Dec 12:00 in India; the server's first page view 5 hours before.
  const people: Seen[] = [
    { id: 'p1', last: ago(1), server: 2, serverFirst: ago(5) },
    { id: 'p2', last: ago(2), server: 2, views: 0, clicks: 0, serverFirst: ago(4) },
    { id: 'p3', last: ago(3) },
    // Gone before the server counted anyone: neither count can see it.
    { id: 'p4', last: ago(30) },
    { id: 'p5', last: ago(48) },
  ];
  mockPostHog(t, new Map(censusAnswers('30d', { people })), NETS);
  const text = textOf(await render('30d'));
  assert.ok(
    text.includes(
      'since 19 dec: server saw 2 readers · script reported 2 · 1 blocked it'
    ),
    text.slice(0, 600)
  );
});

test('without a server page view among the readers, the reconciliation line is hidden', async (t) => {
  connect();
  // Only the owner's browser has one, and it is left out.
  const cast = { owners: [{ ...OWNER, server: 1 }] };
  mockPostHog(t, new Map(censusAnswers('30d', cast)), NETS);
  const html = await render('30d');
  assert.ok(!textOf(html).includes('server saw'));
  assert.ok(!html.includes('seen='));
});

test('readers one fingerprint links to someone already counted are said under the headline', async (t) => {
  connect();
  const shapes: [Record<string, string>, string | null][] = [
    [{ p1: 'fp-a', p2: 'fp-a' }, '1 is probably a person already counted'],
    // The iPhone shares the fingerprint and the address: three ids, one person.
    [{ p1: 'fp-a', p2: 'fp-a', p3: 'fp-a' }, '2 are probably people already counted'],
    // A shared fingerprint on different networks links nobody.
    [{ p1: 'fp-a', p4: 'fp-a' }, null],
  ];
  for (const [fps, line] of shapes) {
    mockPostHog(t, new Map(censusAnswers('30d', { fps })), NETS);
    const html = await render('30d');
    const headline = cardText(html, 'people who visited');
    if (line === null) assert.ok(!headline.includes('already counted'), headline);
    else assert.ok(headline.includes(line), headline);
  }
});

test('the cards that only the script feeds say so', async (t) => {
  connect();
  mockPostHog(
    t,
    new Map<string, unknown[][]>([
      ...censusAnswers('30d'),
      [totalsSql('30d', leaveMine), [[15, 40, 10, 22]]],
      [trendSql('30d', leaveMine), [[0, 5, 4, 8, '2026-12-05', 14]]],
      [visitsSql('30d', leaveMine), [[1, 5, 7, 700, '2026-12-05', 14]]],
      [flowSql('30d', leaveMine), [['$direct', '/blog/hello', null, null, 6]]],
    ]),
    NETS
  );
  const html = await render('30d');
  for (const title of [
    'people who visited',
    'how well they read',
    'how they moved through the site',
  ]) {
    assert.ok(cardText(html, title).includes('script readers only'), title);
  }
  for (const title of ['how often they come', 'what network they’re on']) {
    assert.ok(!cardText(html, title).includes('script readers only'), title);
  }
});

test('four group cards count people and open their group; the latest five link on', async (t) => {
  connect();
  mockPostHog(t, new Map(censusAnswers('30d')), NETS);
  const html = await render('30d');
  const text = textOf(html);
  const group = (dim: string, value: string) =>
    `href="/dashboard/analytics/visitors?range=30d&amp;group=${dim}:${value}"`;
  const card = (title: string) => cardText(html, title);
  // Seven people: one regular, one who came back, five first-timers.
  assert.match(
    card('how often they come'),
    /first time5 people.*came back1 people.*regulars1 people/
  );
  assert.ok(html.includes(group('loyalty', 'first-time')));
  assert.ok(html.includes(group('loyalty', 'regular')));
  assert.match(
    card('what they come for'),
    /home page only5 people.*blog1 people.*daily1 people/
  );
  assert.ok(html.includes(group('reads', 'blog')));
  assert.match(card('how well they read'), /to the end1 people.*a glance6 people/);
  assert.ok(html.includes(group('depth', 'end')));
  const network = card('what network they’re on');
  assert.match(
    network,
    /mobile data1 people.*home or office line3 people.*unknown3 people/
  );
  assert.ok(network.includes('top networks: example broadband 3 · example mobile 1'));
  assert.ok(html.includes(group('network', 'line')));

  // The owner's browser and the bots are in no card.
  const latest = html.slice(html.indexOf('latest visitors</h2>'));
  const rows = latest.slice(0, latest.indexOf('</section>'));
  assert.equal(count(rows, 'href="/dashboard/analytics/visitors/'), 5);
  for (const id of ['p1', 'p5'])
    assert.ok(rows.includes(`/visitors/${id}?range=30d"`), id);
  for (const id of ['p6', 'p7', 'owner-a', 'bot-new'])
    assert.ok(!rows.includes(`/visitors/${id}?`), id);
  assert.ok(rows.includes('href="/dashboard/analytics/visitors?range=30d"'));
  assert.ok(text.includes('all 7 visitors →'));
  assert.ok(text.includes('read Hello there to the end'));
  // what they used and where they are count the same seven.
  assert.ok(html.includes('aria-label="computer 71%, phone 29%"'));
  assert.ok(html.includes('<title>India: 7</title>'));
});

test('where they are names only cities known within 50 km', async (t) => {
  connect();
  const people: Seen[] = [
    { id: 'p1', last: ago(1), city: 'Example Near' },
    { id: 'p2', last: ago(2), city: 'Example Near' },
    { id: 'p3', last: ago(3), city: 'Example Wide', radius: 200 },
    { id: 'p4', last: ago(4), city: 'Example Bare', radius: null },
  ];
  mockPostHog(t, new Map(censusAnswers('30d', { people })), NETS);
  const text = textOf(await render('30d'));
  assert.ok(text.includes('top cities: Example Near 2'), text);
  assert.ok(!text.includes('Example Wide'));
  assert.ok(!text.includes('Example Bare'));
});

test('a population of nobody, or of unknown networks, says so in the group cards', async (t) => {
  connect();
  mockPostHog(t, new Map(censusAnswers('30d', { people: [] })), NETS);
  const html = await render('30d');
  // Four group cards, latest visitors, what they used, where they are.
  assert.equal(count(textOf(html), 'nobody yet.'), 7);

  mockPostHog(t, new Map(censusAnswers('30d')));
  const unknown = textOf(await render('30d'));
  assert.ok(unknown.includes('no network details yet.'));
  assert.ok(!unknown.includes('top networks'));
});

const QUERY_CARDS = [
  'people who visited',
  'right now',
  'where they came from',
  'what they read',
  'how they moved through the site',
  'problems readers hit',
];
const CENSUS_CARDS = CARDS.filter((title) => !QUERY_CARDS.includes(title));

test(
  'the heading, range picker and query cards stream in before the census lands; a failed card shows its error line',
  { timeout: 10_000 },
  async (t) => {
    connect();
    mockPostHog(
      t,
      new Map<string, unknown[][]>([
        ...censusAnswers('30d'),
        [totalsSql('30d', leaveMine), [[15, 40, 10, 22]]],
        [trendSql('30d', leaveMine), [[0, 5, 4, 8, '2026-12-05', 14]]],
        [visitsSql('30d', leaveMine), [[1, 5, 7, 700, '2026-12-05', 14]]],
        [pagesSql('30d', leaveMine), [['/blog/hello', 9]]],
        [sourcesSql('30d', leaveMine), [['Direct', '$direct', 8]]],
        [flowSql('30d', leaveMine), [['$direct', '/blog/hello', null, null, 6]]],
        [liveSql(leaveMine), [[0, 'visitor-a', '/blog/hello']]],
        // problemsSql is left out: PostHog answers 500 for it.
      ]),
      NETS
    );
    // The census's first query waits until the test lets it answer.
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const answer = globalThis.fetch;
    let censusHeld = false;
    t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
      if (
        new URL(String(input)).hostname === 'us.posthog.com' &&
        JSON.parse(String(init.body)).query.query === seenSql('30d')
      ) {
        censusHeld = true;
        await held;
      }
      return answer(input, init);
    });

    const page = await AnalyticsPage({ searchParams: Promise.resolve({ range: '30d' }) });
    const errors: unknown[] = [];
    const stream = await renderToReadableStream(page, {
      onError: (error) => void errors.push(error),
    });
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let html = '';
    /** Reads on until `enough` holds or the stream ends. */
    const readUntil = async (enough: (html: string) => boolean) => {
      while (!enough(html)) {
        const chunk = await reader.read();
        if (chunk.done) return;
        html += decoder.decode(chunk.value, { stream: true });
      }
    };

    await readUntil((sent) =>
      QUERY_CARDS.every((title) => sent.includes(`${title}</h2>`))
    );
    assert.ok(censusHeld, 'the census was asked and is still waiting');
    // The heading and the range picker lead the page.
    assert.ok(html.indexOf('analytics</h1>') >= 0);
    assert.ok(html.indexOf('href="?range=7d"') >= 0);
    assert.ok(html.indexOf('analytics</h1>') < html.indexOf('people who visited</h2>'));
    for (const title of QUERY_CARDS) assert.ok(html.includes(`${title}</h2>`), title);
    const early = textOf(html);
    assert.ok(early.includes('direct or apps'));
    assert.ok(early.includes('direct → Hello there → left'));
    // The failed query costs its own card only.
    assert.equal(count(html, SECTION_ERROR), 1);
    assert.ok(cardText(html, 'problems readers hit').includes(SECTION_ERROR));
    // The census-fed parts are still placeholders.
    for (const title of CENSUS_CARDS) assert.ok(!html.includes(`${title}</h2>`), title);
    assert.ok(!early.includes('left out'));

    release();
    await readUntil(() => false);
    const text = textOf(html);
    for (const title of CENSUS_CARDS) assert.ok(html.includes(`${title}</h2>`), title);
    assert.ok(text.includes('left out: 1 visitor that was you · 2 automated'));
    assert.ok(text.includes('all 7 visitors →'));
    assert.deepEqual(errors, []);
  }
);

test('ids the census labelled on this load reach every card query as values, never as SQL', async (t) => {
  connect();
  const calls = mockPostHog(t, new Map(censusAnswers('30d')), NETS);
  await render('30d');
  for (const sql of cardSql('30d')) {
    assert.ok(calls.sql.includes(sql), sql);
    assert.deepEqual(calls.values.get(sql), { pending: ['bot-new', 'owner-a'] }, sql);
  }
  for (const sql of calls.sql) {
    assert.ok(!sql.includes('bot-new') && !sql.includes('owner-a'), sql);
  }
});

test('the cards start beside the census, and run again with the ids it labelled', async (t) => {
  connect();
  const calls = mockPostHog(t, new Map(censusAnswers('30d')), NETS);
  const problems = problemsSql('30d', leaveMine);
  t.mock.method(globalThis, 'fetch', wrapProblems(globalThis.fetch, problems));
  const text = textOf(await render('30d'));
  // Asked twice: at once with nothing pending, then with the census's ids.
  assert.equal(calls.sql.filter((sql) => sql === problems).length, 2);
  assert.ok(text.includes('times a page broke4'), text);
  assert.ok(!text.includes('times a page broke7'), 'the first answer is dropped');
  // The first ask goes out before the census's last query does.
  assert.ok(calls.sql.indexOf(problems) < calls.sql.indexOf(CHROME_SQL));
});

test('with nothing pending, the cards’ first answers stand: each query asked once', async (t) => {
  connect();
  const calls = mockPostHog(
    t,
    new Map(censusAnswers('30d', { owners: [], bots: [BOTS[1]] })),
    NETS
  );
  await render('30d');
  for (const sql of cardSql('30d')) {
    assert.equal(calls.sql.filter((s) => s === sql).length, 1, sql);
    assert.deepEqual(calls.values.get(sql), { pending: [] }, sql);
  }
});

test('?me=1 counts the owner’s visitors: rows, links and card queries', async (t) => {
  connect();
  const calls = mockPostHog(t, new Map(censusAnswers('30d')), NETS);
  const html = await render('30d', '1');
  const text = textOf(html);
  for (const sql of calls.sql) assert.ok(!sql.includes('visitor_mine IN'), sql);
  for (const sql of cardSql('30d', keepMine)) {
    assert.deepEqual(calls.values.get(sql), { pending: ['bot-new'] }, sql);
  }
  assert.ok(html.includes('/dashboard/analytics/visitors/owner-a?range=30d&amp;me=1"'));
  assert.ok(text.includes('you'));
  assert.ok(text.includes('all 8 visitors →'));
  assert.ok(
    html.includes(
      'href="/dashboard/analytics/visitors?range=30d&amp;me=1&amp;group=loyalty:first-time"'
    )
  );
  // A range change keeps the owner's visitors in.
  assert.ok(html.includes('href="?range=7d&amp;me=1"'));

  const leave = mockPostHog(t, new Map(censusAnswers('30d')), NETS);
  await render('30d');
  assert.ok(leave.sql.includes(totalsSql('30d', leaveMine)));
  assert.ok(totalsSql('30d', leaveMine).includes('visitor_mine IN'));
});

test('cards show their numbers; one failed query costs only its card', async (t) => {
  connect();
  const asked = mockPostHog(
    t,
    new Map<string, unknown[][]>([
      ...censusAnswers('7d'),
      [totalsSql('7d', leaveMine), [[15, 40, 10, 22]]],
      [
        trendSql('7d', leaveMine),
        [
          [0, 5, 4, 8, '2026-12-05', 14],
          [1, 5, 6, 12, '2026-12-05', 14],
        ],
      ],
      [visitsSql('7d', leaveMine), [[1, 5, 7, 700, '2026-12-05', 14]]],
      [
        pagesSql('7d', leaveMine),
        [
          ['/blog/hello', 9],
          ['/daily/d1', 4],
          ['/gone', 1],
        ],
      ],
      [readDepthSql('7d', leaveMine), [['/blog/hello', 0.72]]],
      [
        sourcesSql('7d', leaveMine),
        [
          ['Direct', '$direct', 8],
          ['Referral', 'news.ycombinator.com', 3],
        ],
      ],
      [flowSql('7d', leaveMine), [['$direct', '/blog/hello', null, null, 6]]],
      [liveSql(leaveMine), [[0, 'visitor-a', '/blog/hello']]],
      // problemsSql is left out: PostHog answers 500 for it.
    ]),
    NETS
  ).sql;
  const html = await render(['bogus']);
  const text = textOf(html);
  assert.ok(asked.includes(problemsSql('7d', leaveMine)));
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
  assert.ok(text.includes('direct → Hello there → left'));
  assert.ok(!html.includes('visitor-a'));
  assert.ok(html.includes('href="https://us.posthog.com/project/777/web"'));
});

test('a forged path or place from a visitor is only ever shown as text', async (t) => {
  connect();
  const forged = '<img src=x onerror=alert(1)>';
  const cast = { people: [{ id: 'p1', city: forged, paths: [forged] }] };
  mockPostHog(
    t,
    new Map<string, unknown[][]>([
      ...censusAnswers('7d', cast),
      [pagesSql('7d', leaveMine), [[forged, 2]]],
      [flowSql('7d', leaveMine), [['$direct', forged, null, null, 2]]],
      [liveSql(leaveMine), [[0, 'visitor-a', forged]]],
      [sourcesSql('7d', leaveMine), [['Referral', forged, 2]]],
    ])
  );
  const html = await render();
  assert.ok(!html.includes('<img'), 'a raw tag reached the page');
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
});

test('an unknown range asks only 7-day windows; today asks from midnight', async (t) => {
  connect();
  const asked = mockPostHog(t, new Map()).sql;
  await render('bogus');
  assert.ok(asked.length > 0);
  const week = new Set(everySql('7d'));
  for (const sql of asked) assert.ok(week.has(sql), sql);

  const today = mockPostHog(t, new Map()).sql;
  await render('today');
  assert.ok(today.some((sql) => sql.includes('toStartOfDay(now())')));
  const day = new Set(everySql('today'));
  for (const sql of today) assert.ok(day.has(sql), sql);
});
