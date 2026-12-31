// The analytics page at /dashboard/analytics: without a PostHog key it says so
// and asks nothing; with one, the heading and range picker come at once and
// each card streams in, either with its numbers or its own "try again" line
// when its query fails, without taking the page down. The cards count readers
// only, by the `visitor_kind` decided at the visit; the owner's own visitors
// come back with `?me=1`, quick looks have their own list, and automated
// visitors are only counted. PostHog is a mocked fetch answering by SQL text;
// the Keystatic reader is tests/fakes/reader.ts. Fixtures use invented public
// addresses only.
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
  clearHogQLCache,
  flowSql,
  liveSql,
  problemsSql,
  type Audience,
} from '@/lib/posthog/query';
import {
  PEOPLE_KEYS,
  activitySql,
  arrivalsSql,
  peopleSql,
  type PeopleKey,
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
  /** Label batches sent to PostHog's capture API. */
  batches: unknown[];
};

/**
 * Answers each HogQL query by its SQL (a missing entry is a 500) and each
 * capture batch with `batchStatus`. Starts from an empty one-minute cache, so
 * each render asks PostHog again.
 */
function mockPostHog(
  t: TestContext,
  answers: Map<string, unknown[][]>,
  batchStatus = 200
): Calls {
  clearHogQLCache();
  const calls: Calls = { sql: [], values: new Map(), batches: [] };
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === 'us.i.posthog.com') {
      assert.equal(url.pathname, '/batch/');
      calls.batches.push(JSON.parse(String(init.body)));
      return new Response(null, { status: batchStatus });
    }
    assert.equal(url.hostname, 'us.posthog.com', `asked ${url.hostname}`);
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

// --- the read's answers ----------------------------------------------------------

const LINE = '1.1.1.10';
const MOBILE = '1.1.1.11';

type Net = { ip: string; name: string; kind: string; asn: string };
const BROADBAND: Net = {
  ip: LINE,
  name: 'example broadband',
  kind: 'line',
  asn: 'AS64500',
};
const CARRIER: Net = {
  ip: MOBILE,
  name: 'example mobile',
  kind: 'mobile',
  asn: 'AS64501',
};

type Who = {
  id: string;
  /** The stored `visitor_kind`; null: PostHog holds no person for the id. */
  kind?: string | null;
  yourWifi?: boolean;
  last?: string;
  /** Seen in the range; false: only in the period before it. */
  current?: boolean;
  days?: number;
  clicks?: number;
  /** The script's page views; 0 with `server` above 0 is a reader who blocked it. */
  views?: number;
  /** Page views the server counted. */
  server?: number;
  /** The earliest server page view; by default 1 Nov when the server saw any. */
  serverFirst?: string;
  net?: Net;
  city?: string;
  radius?: number | null;
  deviceType?: string;
  os?: string;
  browser?: string;
  paths?: string[];
  /** Seconds read and furthest scroll on one page, as the script reported it. */
  read?: { path: string; seconds: number; depth: number };
  fp?: string;
  /** How they first arrived: PostHog's channel and referring site. */
  channel?: string;
  site?: string;
  /** Person properties beyond the ones above, as PostHog holds them. */
  extra?: Partial<Record<PeopleKey, unknown>>;
};

/** The chart bucket every fixture's page views and visits fall in. */
const BUCKET = 5;
const key = (w: Who) => (w.current === false ? 0 : 100000) + BUCKET;

/** One `activitySql` row in the query's column order. */
function activityRow(w: Who): unknown[] {
  const views = w.views ?? 3;
  const clicks = w.clicks ?? 2;
  const paths = w.paths ?? ['/'];
  const read = w.read ? [[[w.read.path], [w.read.seconds]]] : [[[], []]];
  return [
    w.id,
    '2026-12-01T10:00:00.000000+05:30',
    w.last ?? '2026-12-18T10:00:00.000000+05:30',
    w.current === false ? 0 : 1,
    w.days ?? 1,
    1,
    views,
    clicks,
    w.server ?? 0,
    views + clicks,
    paths,
    // The server saw the same pages the script did.
    w.server ? paths : [],
    ['2026-12-18'],
    w.net ? [w.net.ip] : [],
    // `minIf` over no server page view is the epoch.
    w.serverFirst ??
      (w.server ? '2026-11-01T10:00:00.000000+05:30' : '1970-01-01T05:30:00+05:30'),
    ...read,
    w.read ? [[w.read.path], [w.read.depth]] : [[], []],
    views > 0 ? [[key(w)], [views]] : [[], []],
    w.current === false ? [] : paths,
    w.read && w.current !== false ? [[w.read.path], [w.read.depth]] : [[], []],
    w.read && w.current !== false ? [[w.read.path], [1]] : [[], []],
    '2026-12-19',
    12,
    NOW,
  ];
}

/** One `peopleSql` row: `[id, …PEOPLE_KEYS]`. */
function personRow(w: Who): unknown[] {
  const props: Partial<Record<PeopleKey, unknown>> = {
    visitor_kind: w.kind === undefined ? 'reader' : w.kind,
    your_wifi: w.yourWifi ?? null,
    net_ip: w.net?.ip ?? null,
    net_name: w.net?.name ?? null,
    net_kind: w.net?.kind ?? null,
    net_asn: w.net?.asn ?? null,
    $geoip_city_name: w.city ?? 'New Delhi',
    $geoip_subdivision_1_name: 'Delhi',
    $geoip_country_code: 'IN',
    $geoip_country_name: 'India',
    $geoip_accuracy_radius: w.radius === undefined ? 20 : w.radius,
    $device_type: w.deviceType ?? 'Desktop',
    $os: w.os ?? 'Windows',
    $os_version: '10',
    $browser: w.browser ?? 'Chrome',
    $browser_version: 159,
    $screen_width: 1920,
    $screen_height: 1080,
    intl_zone: 'Asia/Kolkata',
    fp_id: w.fp ?? null,
    ...w.extra,
  };
  return [w.id, ...PEOPLE_KEYS.map((k) => props[k] ?? null)];
}

/** One `arrivalsSql` row: one visit of a minute in the fixtures' bucket. */
function arrivalRow(w: Who): unknown[] {
  const channel = w.channel ?? 'Direct';
  return [
    w.id,
    channel,
    w.site ?? null,
    60,
    [[key(w)], [1]],
    [[key(w)], [60]],
    w.current === false ? [[], []] : [[`${channel}\n${w.site ?? '$direct'}`], [1]],
  ];
}

/** Hours before NOW, as PostHog writes a timestamp. */
const ago = (hours: number) =>
  new Date(Date.parse(NOW) - hours * 3_600_000).toISOString().replace('Z', '+00:00');

/** Seven readers, the owner's browser, two automated visitors, a quick look. */
const PEOPLE: Who[] = [
  {
    id: 'p1',
    last: ago(1),
    days: 4,
    net: BROADBAND,
    paths: ['/', '/blog/hello'],
    read: { path: '/blog/hello', seconds: 95, depth: 0.95 },
    channel: 'Organic Search',
    site: 'www.example.com',
  },
  { id: 'p2', last: ago(2), days: 2, net: BROADBAND, paths: ['/daily/d1'] },
  {
    id: 'p3',
    last: ago(3),
    net: BROADBAND,
    deviceType: 'Mobile',
    os: 'iOS',
    browser: 'Mobile Safari',
  },
  { id: 'p4', last: ago(4), net: CARRIER, deviceType: 'Mobile', os: 'Android' },
  { id: 'p5', last: ago(5) },
  { id: 'p6', last: ago(6), city: 'Mumbai' },
  { id: 'p7', last: ago(7) },
];
const OWNER: Who = { id: 'owner-a', kind: 'you', last: ago(0.5), os: 'Mac OS X' };
const OWNER_B: Who = { id: 'owner-b', kind: 'you', last: ago(0.6), os: 'Mac OS X' };
const BOTS: Who[] = [
  { id: 'bot-new', kind: 'automated', clicks: 0 },
  { id: 'bot-old', kind: 'automated', clicks: 0 },
];
const GLANCE: Who = { id: 'glance', kind: 'quick look', views: 1, clicks: 0 };

type Cast = { people?: Who[]; owners?: Who[]; bots?: Who[]; others?: Who[] };

/** The read's three answers for a cast of visitors. */
function readAnswers(
  range: AnalyticsRange,
  { people = PEOPLE, owners = [OWNER], bots = BOTS, others = [GLANCE] }: Cast = {}
): [string, unknown[][]][] {
  const everyone = [...owners, ...people, ...bots, ...others];
  return [
    [activitySql(range), everyone.map(activityRow)],
    [peopleSql(range), everyone.filter((w) => w.kind !== null).map(personRow)],
    [arrivalsSql(range), everyone.map(arrivalRow)],
  ];
}

const leaveMine: Audience = { mine: false };
const keepMine: Audience = { mine: true };

/** The three queries of the cards the read does not feed. */
function cardSql(range: AnalyticsRange, audience = leaveMine): string[] {
  return [flowSql(range, audience), problemsSql(range, audience), liveSql(audience)];
}

/** Every query the page asks for one range. */
function everySql(range: AnalyticsRange, audience = leaveMine): string[] {
  return [
    activitySql(range),
    peopleSql(range),
    arrivalsSql(range),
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
  const calls = mockPostHog(t, new Map(readAnswers('7d')));
  session.signedIn = false;
  await assert.rejects(render('7d', '1'), /redirect to sign-in/);
  assert.deepEqual(session.checked, ['/dashboard/analytics']);
  assert.deepEqual(calls.sql, []);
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
  mockPostHog(t, new Map(readAnswers('30d')));

  session.signedIn = false;
  await assert.rejects(render('30d'), /redirect to sign-in/);
  assert.equal(redis.sets.length, 0);

  session.signedIn = true;
  await render('30d');
  assert.deepEqual(
    redis.sets.filter((s) => s.key.startsWith('visitors:owner-line:')),
    [{ key: 'visitors:owner-line:1.1.1.77', ex: 7 * 86_400 }]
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
  mockPostHog(t, new Map(readAnswers('30d')));
  const text = textOf(await render('30d'));
  assert.ok(text.includes('all 7 visitors →'));
  assert.ok(
    errors.includes('analytics: owner address not recorded (Error)'),
    errors.join('\n')
  );
  assert.ok(errors.every((line) => !line.includes('1.1.1.77')));
});

test('the groups the page worked out are saved to PostHog one way, never a label decided at the visit', async (t) => {
  connect();
  process.env.NEXT_PUBLIC_POSTHOG_KEY = 'phc_page_test';
  // Ids no other test saves, so nothing is remembered as sent already.
  const people: Who[] = [
    { ...PEOPLE[0], id: 'save-1' },
    // Its groups are stored as they are: nothing to send.
    {
      id: 'save-2',
      last: ago(2),
      extra: {
        visitor_loyalty: 'first-time',
        visitor_reads: 'home',
        visitor_depth: 'glance',
        visitor_source: 'direct or apps',
      },
    },
  ];
  const calls = mockPostHog(
    t,
    new Map(readAnswers('30d', { people, owners: [], bots: [], others: [] }))
  );
  await render('30d');
  assert.equal(calls.batches.length, 1);
  const { api_key, batch } = calls.batches[0] as {
    api_key: string;
    batch: { properties: { distinct_id: string; $set: Record<string, string> } }[];
  };
  assert.equal(api_key, 'phc_page_test');
  assert.deepEqual(
    batch.map((b) => [b.properties.distinct_id, b.properties.$set]),
    [
      [
        'save-1',
        {
          visitor_loyalty: 'regular',
          visitor_reads: 'blog',
          visitor_depth: 'end',
          visitor_source: 'search',
        },
      ],
    ]
  );
});

test('a failed save of the groups leaves the page as it is', async (t) => {
  connect();
  process.env.NEXT_PUBLIC_POSTHOG_KEY = 'phc_page_test';
  const errors: string[] = [];
  t.mock.method(console, 'error', (line: string) => errors.push(line));
  const people = PEOPLE.map((w) => ({ ...w, id: `unsaved-${w.id}` }));
  const calls = mockPostHog(t, new Map(readAnswers('30d', { people })), 503);
  const html = await render('30d');
  assert.equal(calls.batches.length, 1);
  assert.ok(textOf(html).includes('all 7 visitors →'));
  assert.equal(count(html, SECTION_ERROR), 3, 'only the three unanswered queries');
});

test('without a PostHog key the page says analytics is not connected and asks nothing', async (t) => {
  const calls = mockPostHog(t, new Map());
  const html = await render();
  assert.ok(html.includes(NOT_CONNECTED));
  assert.ok(!html.includes(SECTION_ERROR));
  assert.deepEqual(calls.sql, []);
});

/** The cards the read does not feed. */
const QUERY_CARDS = [
  'right now',
  'how they moved through the site',
  'problems readers hit',
];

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
const READ_CARDS = CARDS.filter((title) => !QUERY_CARDS.includes(title));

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

test('a failed read of the visitors leaves the three query cards working and fails the ten it feeds', async (t) => {
  connect();
  const errors: string[] = [];
  t.mock.method(console, 'error', (line: string) => errors.push(line));
  mockPostHog(
    t,
    new Map<string, unknown[][]>([
      // The activity query is left out: PostHog answers 500 for it.
      ...readAnswers('30d').filter(([sql]) => sql !== activitySql('30d')),
      [flowSql('30d', leaveMine), [['$direct', '/blog/hello', null, null, 6]]],
      [problemsSql('30d', leaveMine), [[1, 0, 0]]],
      [liveSql(leaveMine), [[0, 'visitor-a', '/blog/hello']]],
    ])
  );
  const html = await render('30d');
  const text = textOf(html);
  assert.equal(count(html, SECTION_ERROR), READ_CARDS.length);
  for (const title of READ_CARDS) {
    assert.ok(cardText(html, title).includes(SECTION_ERROR), title);
  }
  assert.ok(text.includes('direct → Hello there → left'));
  assert.ok(text.includes('times a page broke1'));
  assert.ok(!text.includes('left out'));
  assert.ok(
    errors.includes(
      'analytics: visitors failed (PostHogQueryError: PostHog query failed with HTTP 500)'
    ),
    errors.join('\n')
  );
});

test('the left-out line in each of its shapes, and its switch', async (t) => {
  connect();
  const shapes: { cast: Cast; me?: string; line: string; link: string | null }[] = [
    {
      cast: {},
      line: '7 readers · 1 quick look · left out: 1 visitor that was you · 2 automated',
      link: 'include mine',
    },
    {
      cast: {},
      me: '1',
      line: '7 readers · 1 quick look · including 1 visitor that was you · left out: 2 automated',
      link: 'leave mine out',
    },
    {
      cast: { owners: [OWNER, OWNER_B], others: [] },
      line: '7 readers · left out: 2 visitors that were you · 2 automated',
      link: 'include mine',
    },
    {
      cast: { bots: [], others: [] },
      line: '7 readers · left out: 1 visitor that was you',
      link: 'include mine',
    },
    {
      cast: {
        owners: [],
        others: [GLANCE, { ...GLANCE, id: 'glance-2' }, { id: 'new', kind: null }],
      },
      line: '7 readers · 2 quick looks · left out: 2 automated · 1 not labelled yet',
      link: null,
    },
    {
      cast: { owners: [], bots: [], others: [] },
      line: '7 readers · nothing left out.',
      link: null,
    },
    {
      cast: { people: [PEOPLE[0]], owners: [], bots: [], others: [] },
      line: '1 reader · nothing left out.',
      link: null,
    },
  ];
  for (const { cast, me, line, link } of shapes) {
    mockPostHog(t, new Map(readAnswers('30d', cast)));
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

test('the quick looks are counted apart from the cards and open their own list', async (t) => {
  connect();
  const glances = [GLANCE, { ...GLANCE, id: 'glance-2' }, { ...GLANCE, id: 'glance-3' }];
  mockPostHog(t, new Map(readAnswers('30d', { others: glances })));
  const html = await render('30d');
  const quick = html.match(/<a [^>]*>3 quick looks<\/a>/)?.[0];
  assert.ok(quick, 'the quick looks are a link');
  assert.ok(
    quick.includes('href="/dashboard/analytics/visitors?range=30d&amp;kind=quick"'),
    quick
  );
  // Seven readers, the quick looks in no card.
  assert.ok(textOf(html).includes('all 7 visitors →'));
  assert.ok(cardText(html, 'people who visited').includes('visitors7'));
  for (const id of ['glance', 'glance-2']) assert.ok(!html.includes(`/visitors/${id}?`));

  mockPostHog(t, new Map(readAnswers('30d', { others: glances })));
  const mine = await render('30d', '1');
  assert.ok(
    mine.includes(
      'href="/dashboard/analytics/visitors?range=30d&amp;me=1&amp;kind=quick"'
    )
  );
});

/** One card's words, from its heading to the end of its section. */
function cardText(html: string, title: string): string {
  const at = html.indexOf(`${title}</h2>`);
  assert.ok(at > 0, title);
  return textOf(html.slice(at, html.indexOf('</section>', at)));
}

test('a reader whose old labels still say it was the owner counts as the reader it is (19 Dec)', async (t) => {
  connect();
  // Stored at the visit as a reader; the census of before wrote `visitor_mine`
  // and the browser the test-user flag. Neither is read to decide who counts.
  const stale: Who = {
    id: 'stale-reader',
    last: ago(0.2),
    extra: { visitor_kind: 'reader' },
  };
  const calls = mockPostHog(
    t,
    new Map(readAnswers('30d', { people: [stale], owners: [], bots: [], others: [] }))
  );
  const html = await render('30d');
  const text = textOf(html);
  assert.ok(cardText(html, 'people who visited').includes('visitors1'));
  assert.ok(html.includes('/visitors/stale-reader?range=30d"'));
  assert.ok(text.includes('all 1 visitor →'));
  assert.ok(text.includes('nothing left out.'));
  for (const sql of calls.sql) {
    assert.ok(!sql.includes('visitor_mine'), sql);
    assert.ok(!sql.includes('$internal_or_test_user'), sql);
  }
  for (const sql of cardSql('30d')) {
    assert.ok(calls.sql.includes(sql), sql);
    assert.ok(sql.includes("person.properties.visitor_kind IN ('reader')"), sql);
  }
});

test('the reconciliation line: what the server saw, what the script reported, who blocked it, each opening its list', async (t) => {
  connect();
  const people: Who[] = [
    { id: 'p1', last: ago(1), server: 2 },
    // The server saw two pages; the script sent nothing.
    { id: 'p2', last: ago(2), server: 2, views: 0, clicks: 0 },
    { id: 'p3', last: ago(3) },
  ];
  const cast = { people, owners: [{ ...OWNER, server: 1 }] };
  mockPostHog(t, new Map(readAnswers('30d', cast)));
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
  mockPostHog(t, new Map(readAnswers('30d', cast)));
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
  const people: Who[] = [
    { id: 'p1', last: ago(1), server: 2, serverFirst: ago(5) },
    { id: 'p2', last: ago(2), server: 2, views: 0, clicks: 0, serverFirst: ago(4) },
    { id: 'p3', last: ago(3) },
    // Gone before the server counted anyone: neither count can see it.
    { id: 'p4', last: ago(30) },
    { id: 'p5', last: ago(48) },
  ];
  mockPostHog(t, new Map(readAnswers('30d', { people })));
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
  mockPostHog(t, new Map(readAnswers('30d', cast)));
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
    const people = PEOPLE.map((w) => ({ ...w, fp: fps[w.id] }));
    mockPostHog(t, new Map(readAnswers('30d', { people })));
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
      ...readAnswers('30d'),
      [flowSql('30d', leaveMine), [['$direct', '/blog/hello', null, null, 6]]],
    ])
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
  mockPostHog(t, new Map(readAnswers('30d')));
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

  // The owner's browser, the bots and the quick look are in no card.
  const latest = html.slice(html.indexOf('latest visitors</h2>'));
  const rows = latest.slice(0, latest.indexOf('</section>'));
  assert.equal(count(rows, 'href="/dashboard/analytics/visitors/'), 5);
  for (const id of ['p1', 'p5'])
    assert.ok(rows.includes(`/visitors/${id}?range=30d"`), id);
  for (const id of ['p6', 'p7', 'owner-a', 'bot-new', 'glance'])
    assert.ok(!rows.includes(`/visitors/${id}?`), id);
  assert.ok(rows.includes('href="/dashboard/analytics/visitors?range=30d"'));
  assert.ok(text.includes('all 7 visitors →'));
  assert.ok(text.includes('read Hello there to the end'));
  // what they used and where they are count the same seven.
  assert.ok(html.includes('aria-label="computer 71%, phone 29%"'));
  assert.ok(html.includes('<title>India: 7</title>'));
});

test('a reader on an address the owner used is tagged your wifi, in the owner’s accent', async (t) => {
  connect();
  const people = [{ ...PEOPLE[4], yourWifi: true }, ...PEOPLE.slice(5)];
  mockPostHog(t, new Map(readAnswers('30d', { people })));
  const html = await render('30d');
  const row = html.split('<li>').find((li) => li.includes('/visitors/p5?'));
  assert.ok(row);
  const tag = row.match(/<span class="([^"]*)">your wifi<\/span>/);
  assert.ok(tag, row);
  assert.ok(tag[1].includes('text-blue-600'), tag[1]);
  // A reader still: counted in the cards.
  assert.ok(cardText(html, 'people who visited').includes('visitors3'));
});

test('where they are names only cities two sources agree on', async (t) => {
  connect();
  const near = { edge_city: 'Example Near', edge_country: 'IN' };
  const people: Who[] = [
    { id: 'p1', last: ago(1), city: 'Example Near', extra: near },
    { id: 'p2', last: ago(2), city: 'Example Near', extra: near },
    // One source alone, then two that clash.
    { id: 'p3', last: ago(3), city: 'Example Wide' },
    { id: 'p4', last: ago(4), city: 'Example Bare', extra: near },
  ];
  mockPostHog(t, new Map(readAnswers('30d', { people })));
  const text = textOf(await render('30d'));
  assert.ok(text.includes('top cities: Example Near 2'), text);
  assert.ok(!text.includes('Example Wide'));
  assert.ok(!text.includes('Example Bare'));
});

test('a population of nobody, or of unknown networks, says so in the group cards', async (t) => {
  connect();
  mockPostHog(t, new Map(readAnswers('30d', { people: [] })));
  const html = await render('30d');
  for (const title of READ_CARDS.filter((card) => card !== 'people who visited')) {
    assert.ok(cardText(html, title).includes('nobody yet.'), title);
  }

  const unknown = PEOPLE.map((w) => ({ ...w, net: undefined }));
  mockPostHog(t, new Map(readAnswers('30d', { people: unknown })));
  const text = textOf(await render('30d'));
  assert.ok(text.includes('no network details yet.'));
  assert.ok(!text.includes('top networks'));
});

test(
  'the heading, range picker and query cards stream in before the read lands; a failed card shows its error line',
  { timeout: 10_000 },
  async (t) => {
    connect();
    mockPostHog(
      t,
      new Map<string, unknown[][]>([
        ...readAnswers('30d'),
        [flowSql('30d', leaveMine), [['$direct', '/blog/hello', null, null, 6]]],
        [liveSql(leaveMine), [[0, 'visitor-a', '/blog/hello']]],
        // problemsSql is left out: PostHog answers 500 for it.
      ])
    );
    // The read's activity query waits until the test lets it answer.
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const answer = globalThis.fetch;
    let readHeld = false;
    t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
      if (
        new URL(String(input)).hostname === 'us.posthog.com' &&
        JSON.parse(String(init.body)).query.query === activitySql('30d')
      ) {
        readHeld = true;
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

    // The query cards land whole while the read is held (a hang here times out).
    await readUntil(
      (sent) =>
        QUERY_CARDS.every((title) => sent.includes(`${title}</h2>`)) &&
        textOf(sent).includes('direct → Hello there → left')
    );
    assert.ok(readHeld, 'the read was asked and is still waiting');
    // The heading and the range picker lead the page.
    assert.ok(html.indexOf('analytics</h1>') >= 0);
    assert.ok(html.indexOf('href="?range=7d"') >= 0);
    for (const title of QUERY_CARDS) assert.ok(html.includes(`${title}</h2>`), title);
    // The failed query costs its own card only.
    assert.equal(count(html, SECTION_ERROR), 1);
    assert.ok(cardText(html, 'problems readers hit').includes(SECTION_ERROR));
    // The read-fed parts are still placeholders.
    for (const title of READ_CARDS) assert.ok(!html.includes(`${title}</h2>`), title);
    assert.ok(!textOf(html).includes('left out'));

    release();
    await readUntil(() => false);
    const text = textOf(html);
    for (const title of READ_CARDS) assert.ok(html.includes(`${title}</h2>`), title);
    assert.ok(
      text.includes(
        '7 readers · 1 quick look · left out: 1 visitor that was you · 2 automated'
      )
    );
    assert.ok(text.includes('all 7 visitors →'));
    assert.deepEqual(errors, []);
  }
);

test('six PostHog queries in all, each asked once, with no ids in them', async (t) => {
  connect();
  const calls = mockPostHog(t, new Map(readAnswers('30d')));
  await render('30d');
  assert.deepEqual([...calls.sql].sort(), [...everySql('30d')].sort());
  for (const sql of calls.sql) {
    assert.deepEqual(calls.values.get(sql), {}, sql);
    for (const id of ['bot-new', 'owner-a', 'p1'])
      assert.ok(!sql.includes(`'${id}'`), sql);
  }
});

test('a reload within a minute asks PostHog for the visitors again only for the live card', async (t) => {
  connect();
  const calls = mockPostHog(
    t,
    new Map<string, unknown[][]>([
      ...readAnswers('30d'),
      [flowSql('30d', leaveMine), []],
      [problemsSql('30d', leaveMine), [[0, 0, 0]]],
    ])
  );
  await render('30d');
  await render('30d');
  assert.equal(calls.sql.filter((sql) => sql === liveSql(leaveMine)).length, 2);
  for (const sql of everySql('30d').filter((s) => s !== liveSql(leaveMine))) {
    assert.equal(calls.sql.filter((s) => s === sql).length, 1, sql);
  }
});

test('?me=1 counts the owner’s visitors: rows, links, cards and card queries', async (t) => {
  connect();
  const calls = mockPostHog(t, new Map(readAnswers('30d')));
  const html = await render('30d', '1');
  const text = textOf(html);
  for (const sql of cardSql('30d', keepMine)) {
    assert.ok(calls.sql.includes(sql), sql);
    assert.ok(sql.includes("visitor_kind IN ('reader', 'you')"), sql);
  }
  assert.ok(html.includes('/dashboard/analytics/visitors/owner-a?range=30d&amp;me=1"'));
  assert.ok(text.includes('you'));
  assert.ok(text.includes('all 8 visitors →'));
  assert.ok(cardText(html, 'people who visited').includes('visitors8'));
  assert.ok(
    html.includes(
      'href="/dashboard/analytics/visitors?range=30d&amp;me=1&amp;group=loyalty:first-time"'
    )
  );
  // A range change keeps the owner's visitors in.
  assert.ok(html.includes('href="?range=7d&amp;me=1"'));

  const leave = mockPostHog(t, new Map(readAnswers('30d')));
  const without = await render('30d');
  assert.ok(leave.sql.includes(flowSql('30d', leaveMine)));
  assert.ok(flowSql('30d', leaveMine).includes("visitor_kind IN ('reader')"));
  assert.ok(cardText(without, 'people who visited').includes('visitors7'));
});

test('cards show their numbers from the readers alone; one failed query costs only its card', async (t) => {
  connect();
  const people: Who[] = [
    ...PEOPLE,
    // Seen only in the 7 days before: counted in the before numbers only.
    { id: 'before', current: false, last: '2026-12-10T10:00:00.000000+05:30' },
  ];
  const asked = mockPostHog(
    t,
    new Map<string, unknown[][]>([
      ...readAnswers('7d', { people }),
      [flowSql('7d', leaveMine), [['$direct', '/blog/hello', null, null, 6]]],
      [liveSql(leaveMine), [[0, 'visitor-a', '/blog/hello']]],
      // problemsSql is left out: PostHog answers 500 for it.
    ])
  ).sql;
  const html = await render(['bogus']);
  const text = textOf(html);
  assert.ok(asked.includes(problemsSql('7d', leaveMine)));
  assert.equal(count(html, SECTION_ERROR), 1);
  const headline = cardText(html, 'people who visited');
  // Seven readers now against one before; three page views each.
  assert.ok(headline.includes('visitors7'), headline);
  assert.ok(headline.includes('page views21'), headline);
  assert.ok(headline.includes('600% more than the 7 days before'), headline);
  const sources = cardText(html, 'where they came from');
  assert.ok(sources.includes('direct or apps'), sources);
  assert.ok(sources.includes('search'), sources);
  assert.ok(sources.includes('example.com'), sources);
  const pages = cardText(html, 'what they read');
  assert.ok(pages.includes('Hello there'), pages);
  assert.ok(pages.includes('read 95%'), pages);
  assert.ok(pages.includes('daily, Dec 2, 2026'), pages);
  assert.ok(text.includes('direct → Hello there → left'));
  assert.ok(!html.includes('visitor-a'));
  assert.ok(html.includes('href="https://us.posthog.com/project/777/web"'));
});

test('a forged path or place from a visitor is only ever shown as text', async (t) => {
  connect();
  const forged = '<img src=x onerror=alert(1)>';
  const cast = { people: [{ id: 'p1', city: forged, paths: [forged], site: forged }] };
  mockPostHog(
    t,
    new Map<string, unknown[][]>([
      ...readAnswers('7d', cast),
      [flowSql('7d', leaveMine), [['$direct', forged, null, null, 2]]],
      [liveSql(leaveMine), [[0, 'visitor-a', forged]]],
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
