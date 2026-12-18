// The visitors list at /dashboard/analytics/visitors and one visitor's page at
// /dashboard/analytics/visitors/<id>: who came (the owner's own and automated
// visitors left out unless asked for), a group at a time, and what is known
// about one visitor with each of their visits. PostHog and proxycheck are a
// mocked fetch answering by SQL text and address; the Keystatic reader is
// tests/fakes/reader.ts. Fixtures use example.com and documentation addresses.
import { afterEach, beforeEach, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { stub } from '@/tests/alias-hook.mjs';
import { content } from '@/tests/fakes/reader';
import { session } from '@/tests/fakes/analytics-session';
import { request } from '@/tests/fakes/next-headers';
import { setRedis } from '@/tests/fakes/redis';
import { VisitorRedis } from '@/tests/helpers/fake-visitor-redis';

stub('@/lib/reader', '@/tests/fakes/reader');
stub('@/lib/dashboard/session', '@/tests/fakes/analytics-session');
stub('@/lib/redis', '@/tests/fakes/redis');
stub('next/headers', '@/tests/fakes/next-headers');
// Dynamic, not static: the stubs have to be in place before the pages load.
const { default: VisitorsPage } = await import('@/app/dashboard/analytics/visitors/page');
const { default: VisitorPage } =
  await import('@/app/dashboard/analytics/visitors/[id]/page');
const {
  CHROME_SQL,
  RECORDINGS_SQL,
  SESSIONS_SQL,
  TIMELINE_SQL,
  arrivalsSql,
  profilesSql,
  readingSql,
  seenSql,
} = await import('@/lib/visitors/query');
const { visitorName } = await import('@/lib/visitors/labels');

/** The newest believable Chrome among clicks, per month (see `CHROME_SQL`). */
const CHROME: unknown[][] = [['2026-12-01', 159]];

const NOT_CONNECTED = 'analytics isn’t connected yet';
const SECTION_ERROR = 'PostHog didn’t answer, try again in a minute.';
const NOT_FOUND = 'NEXT_HTTP_ERROR_FALLBACK;404';
const NOW = '2026-12-19T02:00:00.000000+05:30';

const HOME = '203.0.113.1';
const PHONE = '203.0.113.2';
const RELAY = '203.0.113.3';
const FAR = '203.0.113.5';
const TOWN = '203.0.113.6';

const entry = (
  asn: string,
  provider: string,
  type: string,
  vpn = false,
  op?: string
) => ({
  network: { asn, provider, organisation: null, type },
  detections: { vpn, proxy: false, tor: false, hosting: type === 'Hosting' },
  operator: op ? { name: op } : null,
});

/** proxycheck v3 entries by address, in its real shape. */
const NETS: Record<string, unknown> = {
  [HOME]: entry('AS64500', 'Example Broadband Ltd', 'Business'),
  [PHONE]: {
    ...entry('AS64501', 'Example Mobile', 'Wireless'),
    location: {
      continent_name: 'Asia',
      country_name: 'India',
      country_code: 'IN',
      region_name: 'Example Region',
      city_name: 'Example Hub',
      latitude: 0,
      longitude: 0,
    },
  },
  [RELAY]: entry('AS64502', 'Example CDN', 'Hosting', true, 'iCloud'),
  [FAR]: entry('AS64503', 'Example Line', 'Residential'),
  [TOWN]: {
    ...entry('AS64504', 'Example Fibre', 'Residential'),
    location: {
      country_name: 'India',
      country_code: 'IN',
      region_name: 'Example Near Region',
      city_name: 'Example Near (Industrial Layout)',
    },
  },
};

type Seen = {
  id: string;
  first?: string;
  last?: string;
  current?: number;
  sessions?: number;
  days?: number;
  views?: number;
  clicks?: number;
  ip?: string | null;
  city?: string | null;
  region?: string | null;
  cc?: string | null;
  country?: string | null;
  geoZone?: string | null;
  zone?: string | null;
  type?: string | null;
  device?: string | null;
  os?: string | null;
  osVersion?: string | null;
  browser?: string | null;
  version?: number | null;
  language?: string | null;
  width?: number | null;
  height?: number | null;
  paths?: string[];
  shared?: string[];
  radius?: number | null;
};

/** One `seen` row, 31 columns, in the query's order (lib/visitors/query.ts). */
function seenRow(s: Seen): unknown[] {
  const or = <T>(v: T | undefined, d: T) => (v === undefined ? d : v);
  return [
    s.id,
    or(s.first, '2026-12-03T10:00:00.000000+05:30'),
    or(s.last, '2026-12-18T10:05:00.000000+05:30'),
    or(s.current, 1),
    or(s.sessions, 1),
    or(s.days, 1),
    or(s.views, 2),
    or(s.clicks, 1),
    or(s.ip, FAR),
    or(s.city, 'Example City'),
    or(s.region, 'Example Region'),
    or(s.cc, 'IN'),
    or(s.country, 'India'),
    or(s.geoZone, 'Asia/Kolkata'),
    or(s.zone, 'Asia/Kolkata'),
    or(s.type, 'Desktop'),
    or(s.device, null),
    or(s.os, 'Windows'),
    or(s.osVersion, '10'),
    or(s.browser, 'Chrome'),
    or(s.version, 159),
    or(s.language, 'en-IN'),
    or(s.width, 1920),
    or(s.height, 1080),
    null,
    'Regular',
    '',
    or(s.paths, ['/']),
    or(s.shared, []),
    or(s.radius, 20),
    NOW,
  ];
}

type Profile = {
  owner?: string;
  kind?: string;
  model?: string;
  gpu?: string;
  memory?: number;
  languages?: string;
};

/** One `profiles` row: id, owner flag, eleven stored labels, eight device facts. */
function profileRow(id: string, p: Profile = {}): unknown[] {
  return [
    id,
    p.owner ?? null,
    p.kind ?? null,
    ...Array(10).fill(null),
    p.model ?? null,
    null,
    null,
    p.gpu ?? null,
    p.memory ?? null,
    null,
    p.languages ?? null,
    null,
  ];
}

/** A one-view visit of a few seconds from a browser whose clock is far from its address. */
const FLEET: Seen = {
  id: 'fleet',
  first: '2026-12-18T10:00:00.000000+05:30',
  last: '2026-12-18T10:00:08.000000+05:30',
  views: 1,
  clicks: 0,
  zone: 'America/New_York',
  geoZone: 'Europe/London',
  version: 146,
};

const OWNER: Seen = {
  id: 'owner',
  ip: HOME,
  os: 'Mac OS X',
  last: '2026-12-19T01:00:00.000000+05:30',
};
const READER: Seen = {
  id: 'reader',
  ip: PHONE,
  type: 'Mobile',
  os: 'Android',
  days: 4,
  sessions: 5,
  views: 36,
  last: '2026-12-19T00:00:00.000000+05:30',
  paths: ['/', '/blog/hello'],
};
const ABROAD: Seen = {
  id: 'abroad',
  ip: RELAY,
  type: 'Mobile',
  os: 'iOS',
  device: 'iPhone',
  city: 'Example Town',
  cc: 'US',
  country: 'United States',
  last: '2026-12-16T09:00:00.000000+05:30',
  paths: ['/daily/d1'],
};

/** Everyone the list's census sees on the 30-day range. */
function listAnswers(
  seen: unknown[][] | number = [
    seenRow(OWNER),
    seenRow(READER),
    seenRow(ABROAD),
    seenRow(FLEET),
  ]
): Map<string, unknown[][] | number> {
  return new Map<string, unknown[][] | number>([
    [seenSql('30d'), seen],
    [profilesSql(), [profileRow('owner', { owner: 'true' })]],
    [readingSql('30d'), [['reader', '/blog/hello', 95, 0.95]]],
    [
      arrivalsSql(),
      [
        ['reader', 'Organic Search', 'www.example.com', 300],
        ['abroad', 'Organic Social', 'social.example.com', 20],
      ],
    ],
    [CHROME_SQL, CHROME],
  ]);
}

type Calls = { sql: string[]; values: unknown[]; batches: unknown[] };

/** PostHog by SQL text (a missing entry or a number is that error status) and proxycheck by address. */
function mockServices(t: TestContext, answers: Map<string, unknown[][] | number>): Calls {
  const calls: Calls = { sql: [], values: [], batches: [] };
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === 'us.i.posthog.com') {
      assert.equal(url.pathname, '/batch/');
      calls.batches.push(JSON.parse(String(init.body)));
      return new Response(null, { status: 200 });
    }
    if (url.hostname === 'proxycheck.io') {
      const ips = (new URLSearchParams(String(init.body)).get('ips') ?? '').split(',');
      return Response.json({
        status: 'ok',
        ...Object.fromEntries(ips.map((ip) => [ip, NETS[ip]])),
      });
    }
    const { query } = JSON.parse(String(init.body));
    calls.sql.push(query.query);
    calls.values.push(query.values);
    const answer = answers.get(query.query);
    if (answer === undefined || typeof answer === 'number') {
      return new Response('boom', { status: typeof answer === 'number' ? answer : 500 });
    }
    return Response.json({ results: answer });
  });
  return calls;
}

type Params = { range?: string; me?: string; group?: string };

async function renderList(params: Params = {}): Promise<string> {
  const page = await VisitorsPage({ searchParams: Promise.resolve(params) });
  return renderToStaticMarkup(page);
}

async function renderVisitor(id: string): Promise<string> {
  const page = await VisitorPage({
    params: Promise.resolve({ id }),
    searchParams: Promise.resolve({ range: '30d' }),
  });
  return renderToStaticMarkup(page);
}

/** The words a person reads, entities decoded: tags dropped. */
function textOf(html: string): string {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&#x27;/g, "'");
}

/** Every href on the page, `&amp;` decoded. */
function hrefs(html: string): string[] {
  return [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1].replace(/&amp;/g, '&'));
}

/** The opening tag of the element carrying `attr`. */
function tagWith(html: string, attr: string): string {
  const at = html.indexOf(attr);
  assert.ok(at >= 0, `no element with ${attr}`);
  return html.slice(html.lastIndexOf('<', at), html.indexOf('>', at) + 1);
}

const rowLinks = (html: string) =>
  hrefs(html).filter((h) => h.startsWith('/dashboard/analytics/visitors/'));

beforeEach(() => {
  setRedis(null);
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

// --- the list ----------------------------------------------------------------

test('list: signed out, the page checks the session and asks PostHog nothing', async (t) => {
  connect();
  const calls = mockServices(t, new Map());
  session.signedIn = false;
  await assert.rejects(renderList(), /redirect to sign-in/);
  assert.deepEqual(session.checked, ['/dashboard/analytics/visitors']);
  assert.deepEqual(calls.sql, []);
});

test('list: without a PostHog key it says analytics is not connected and asks nothing', async (t) => {
  const calls = mockServices(t, new Map());
  const html = await renderList({ range: '30d' });
  assert.ok(html.includes(NOT_CONNECTED));
  assert.ok(html.includes('>visitors</h1>'));
  assert.deepEqual(calls.sql, []);
});

test('list: people only, newest first, each row saying who, where, how and what they read', async (t) => {
  connect();
  mockServices(t, listAnswers());
  const html = await renderList({ range: '30d' });
  const text = textOf(html);

  assert.deepEqual(rowLinks(html), [
    '/dashboard/analytics/visitors/reader?range=30d',
    '/dashboard/analytics/visitors/abroad?range=30d',
  ]);
  assert.ok(text.includes('showing everyone · 2 visitors'));
  // The reader: device · place, the loyalty tag, when, then the second line.
  // On mobile data: the region only, though proxycheck names its hub's city.
  assert.ok(text.includes('android phone · example region, city unknown'));
  // Each row starts with the visitor's stable name.
  assert.ok(text.includes(`${visitorName('reader')}android phone`));
  assert.ok(text.includes('regular'));
  assert.ok(text.includes('2h ago'));
  assert.ok(
    text.includes(
      'example mobile · mobile data · example.com · 5 visits · 36 pages · read Hello there to the end'
    ),
    text
  );
  // Abroad: the country is named, the relay is named without its kind.
  assert.ok(text.includes('iphone · example town, us'));
  assert.ok(
    text.includes('icloud private relay · social.example.com · 1 visit · 2 pages')
  );
  assert.ok(text.includes('read daily, Dec 2, 2026'));
  assert.ok(text.includes('16 dec'));
  // The owner's and the automated visitor are only counted.
  assert.ok(!text.includes('mac · '));
  assert.ok(!html.includes('/visitors/fleet'));
  assert.ok(text.includes('left out: 1 visitor that was you · 1 automated'));
  const toggle = tagWith(html, 'role="switch"');
  assert.ok(toggle.includes('aria-checked="false"'), toggle);
  assert.ok(text.includes('include mine'));
  assert.ok(hrefs(html).includes('/dashboard/analytics/visitors?range=30d&me=1'));
});

test('list: with me=1 the owner’s rows come in, tagged, and the switch leaves them out again', async (t) => {
  connect();
  mockServices(t, listAnswers());
  const html = await renderList({ range: '30d', me: '1' });
  const text = textOf(html);
  assert.deepEqual(rowLinks(html), [
    '/dashboard/analytics/visitors/owner?range=30d&me=1',
    '/dashboard/analytics/visitors/reader?range=30d&me=1',
    '/dashboard/analytics/visitors/abroad?range=30d&me=1',
  ]);
  assert.ok(text.includes('mac · example city'));
  assert.ok(text.includes('you'));
  assert.ok(text.includes('example broadband · home or office line · direct'));
  assert.ok(text.includes('including 1 visitor that was you · left out: 1 automated'));
  assert.ok(text.includes('leave mine out'));
  assert.ok(tagWith(html, 'role="switch"').includes('aria-checked="true"'));
  assert.ok(hrefs(html).includes('/dashboard/analytics/visitors?range=30d'));
});

test('list: a group shows only its people, keeps it across the switch, and show everyone clears it', async (t) => {
  connect();
  mockServices(t, listAnswers());
  const html = await renderList({ range: '30d', group: 'loyalty:regular' });
  const text = textOf(html);
  assert.deepEqual(rowLinks(html), ['/dashboard/analytics/visitors/reader?range=30d']);
  assert.ok(text.includes('showing regulars · 1 visitor · show everyone'), text);
  const links = hrefs(html);
  assert.ok(links.includes('/dashboard/analytics/visitors?range=30d'), 'show everyone');
  assert.ok(
    links.includes('/dashboard/analytics/visitors?range=30d&me=1&group=loyalty:regular'),
    'the switch keeps the group'
  );
});

test('list: a group named after an object property reads as a plain group, not a crash', async (t) => {
  connect();
  mockServices(t, listAnswers());
  const html = await renderList({ range: '30d', group: 'loyalty:constructor' });
  const text = textOf(html);
  assert.ok(text.includes('showing constructor · 0 visitors · show everyone'), text);
  assert.ok(!text.includes('function'));
});

test('list: a signed-in load records the owner’s address the platform saw; signed out it does not', async (t) => {
  connect();
  const redis = new VisitorRedis();
  setRedis(redis);
  request.headers = new Headers({ 'x-vercel-forwarded-for': '2001:db8::7' });
  mockServices(t, listAnswers());

  session.signedIn = false;
  await assert.rejects(renderList({ range: '30d' }), /redirect to sign-in/);
  assert.equal(redis.sets.length, 0);

  session.signedIn = true;
  await renderList({ range: '30d' });
  assert.deepEqual(
    redis.sets.filter((s) => s.key.startsWith('visitors:owner-ip:')),
    [{ key: 'visitors:owner-ip:2001:db8::7', ex: 400 * 86_400 }]
  );
});

test('list: a forged platform address is never written into a key', async (t) => {
  connect();
  const redis = new VisitorRedis();
  setRedis(redis);
  mockServices(t, listAnswers());
  for (const forged of ['2001:db8::1%2F..', '10.0.0.1', 'unknown', 'a:b:c:*']) {
    request.headers = new Headers({ 'x-vercel-forwarded-for': forged });
    await renderList({ range: '30d' });
  }
  assert.deepEqual(
    redis.sets.filter((s) => s.key.startsWith('visitors:owner-ip:')),
    []
  );
});

test('list: the labels are saved to PostHog in one batch before the page answers', async (t) => {
  connect();
  process.env.NEXT_PUBLIC_POSTHOG_KEY = 'phc_list_test';
  const calls = mockServices(t, listAnswers());
  await renderList({ range: '30d' });
  assert.equal(calls.batches.length, 1);
  const { api_key, batch } = calls.batches[0] as {
    api_key: string;
    batch: { properties: { distinct_id: string; $set: Record<string, string> } }[];
  };
  assert.equal(api_key, 'phc_list_test');
  const fleet = batch.find((b) => b.properties.distinct_id === 'fleet');
  assert.deepEqual(fleet?.properties.$set, {
    visitor_kind: 'automated',
    visitor_why: 'clock does not match address',
    visitor_mine: '',
    visitor_loyalty: 'first-time',
    visitor_reads: 'home',
    visitor_depth: 'glance',
    visitor_source: 'other',
    net_name: 'example line',
    net_kind: 'line',
    net_asn: 'AS64503',
  });
});

test('list: a forged group reads as everyone', async (t) => {
  connect();
  mockServices(t, listAnswers());
  const html = await renderList({ range: '30d', group: "loyalty:x' OR 1" });
  assert.ok(textOf(html).includes('showing everyone · 2 visitors'));
});

test('list: at most 200 rows, with a line saying so', async (t) => {
  connect();
  const many = Array.from({ length: 201 }, (_, i) =>
    seenRow({
      id: `v${i}`,
      last: `2026-12-18T10:${String(i % 60).padStart(2, '0')}:00.000000+05:30`,
    })
  );
  mockServices(t, listAnswers(many));
  const html = await renderList({ range: '30d' });
  assert.equal(rowLinks(html).length, 200);
  assert.ok(textOf(html).includes('showing everyone · 201 visitors'));
  assert.ok(textOf(html).includes('showing the latest 200.'));
});

test('list: nobody in the range says so, and there is nothing to switch', async (t) => {
  connect();
  mockServices(t, listAnswers([]));
  const html = await renderList({ range: '30d' });
  const text = textOf(html);
  assert.ok(text.includes('nobody yet.'));
  assert.ok(text.includes('nothing left out.'));
  assert.ok(!html.includes('role="switch"'));
  assert.deepEqual(rowLinks(html), []);
});

test('list: a failed census shows the error line, never the key', async (t) => {
  connect();
  mockServices(t, listAnswers(500));
  const html = await renderList({ range: '30d' });
  assert.ok(html.includes(SECTION_ERROR));
  assert.ok(!html.includes('phx_page_test'));
  assert.deepEqual(rowLinks(html), []);
});

// --- one visitor -------------------------------------------------------------

const ID = 'reader';

/** Event rows newest first: [ts, event, session, path, prevPath, prevSeconds, prevDepth, url, copied]. */
const TIMELINE = [
  [
    '2026-12-19T01:35:00.000000+05:30',
    '$pageleave',
    's1',
    '/blog/hello',
    '/blog/hello',
    255,
    0.95,
    null,
    null,
  ],
  [
    '2026-12-19T01:33:00.000000+05:30',
    '$copy_autocapture',
    's1',
    '/blog/hello',
    null,
    null,
    null,
    null,
    'the cost of being wrong is small',
  ],
  [
    '2026-12-19T01:30:41.000000+05:30',
    '$pageview',
    's1',
    '/blog/hello',
    '/',
    40,
    0.3,
    null,
    null,
  ],
  [
    '2026-12-19T01:30:40.000000+05:30',
    '$autocapture',
    's1',
    '/',
    null,
    null,
    null,
    'https://example.org/x',
    null,
  ],
  [
    '2026-12-19T01:30:00.000000+05:30',
    '$pageview',
    's1',
    '/',
    null,
    null,
    null,
    null,
    null,
  ],
  [
    '2026-12-16T22:15:00.000000+05:30',
    '$pageview',
    's2',
    '/daily/d1',
    null,
    null,
    null,
    null,
    null,
  ],
];

function visitorAnswers(
  seen: unknown[][] | number,
  profiles: unknown[][] = [
    profileRow(ID, {
      model: 'Pixel 9',
      gpu: 'ANGLE (Qualcomm, Adreno (TM) 740, OpenGL ES 3.2)',
      memory: 8,
      languages: 'en-IN, hi',
    }),
  ]
): Map<string, unknown[][] | number> {
  return new Map<string, unknown[][] | number>([
    [seenSql('one'), seen],
    [readingSql('one'), [[ID, '/blog/hello', 255, 0.95]]],
    [profilesSql('one'), profiles],
    [CHROME_SQL, CHROME],
    [TIMELINE_SQL, TIMELINE],
    [
      SESSIONS_SQL,
      [['s1', '2026-12-19T01:30:00.000000+05:30', 185, 'Direct', '$direct']],
    ],
    [RECORDINGS_SQL, [['s1']]],
  ]);
}

const READER_ONE = seenRow({
  ...READER,
  sessions: 2,
  days: 2,
  views: 3,
  osVersion: '16',
  version: 158,
  width: 412,
  height: 915,
});

test('visitor: signed out, the page checks the session and asks PostHog nothing', async (t) => {
  connect();
  const calls = mockServices(t, visitorAnswers([READER_ONE]));
  session.signedIn = false;
  await assert.rejects(renderVisitor(ID), /redirect to sign-in/);
  assert.deepEqual(session.checked, [`/dashboard/analytics/visitors/${ID}`]);
  assert.deepEqual(calls.sql, []);
});

test('visitor: a malformed id is not found and asks PostHog nothing', async (t) => {
  connect();
  const calls = mockServices(t, visitorAnswers([READER_ONE]));
  for (const id of ["a'b", 'a b', 'x'.repeat(65), '']) {
    await assert.rejects(renderVisitor(id), (err: { digest?: string }) => {
      assert.equal(err.digest, NOT_FOUND, id);
      return true;
    });
  }
  assert.deepEqual(calls.sql, []);
});

test('visitor: an id PostHog has never seen is not found', async (t) => {
  connect();
  const calls = mockServices(t, visitorAnswers([], []));
  await assert.rejects(
    renderVisitor('nobody-here'),
    (err: { digest?: string }) => err.digest === NOT_FOUND
  );
  calls.sql.forEach((sql, i) =>
    assert.equal(
      JSON.stringify(calls.values[i]),
      sql === CHROME_SQL ? '{}' : '{"id":"nobody-here"}',
      sql
    )
  );
});

test('visitor: what is known, and each visit with its pages, clicks out, copies and recording', async (t) => {
  connect();
  mockServices(t, visitorAnswers([READER_ONE]));
  const html = await renderVisitor(ID);
  const text = textOf(html);

  assert.ok(
    html.includes('>android phone (pixel 9) · example region, city unknown</h1>'),
    'title'
  );
  assert.ok(text.includes(visitorName(ID)), 'name');
  assert.ok(text.includes('came back'));
  const facts: [string, string][] = [
    ['device', 'android phone (pixel 9) · android 16 · chrome 158'],
    ['hardware', 'adreno 740 · 8 gb · 412 × 915'],
    ['place', 'example region, india · city unknown'],
    ['id', ID],
    ['network', 'example mobile · mobile data · AS64501'],
    ['address', PHONE],
    ['language and clock', 'en-in, hi · asia/kolkata'],
    ['first seen', '3 dec, came in direct'],
    ['visits', '2 visits on 2 days · 3 pages'],
  ];
  for (const [term, value] of facts) {
    assert.ok(
      html.includes(`<dt`) && text.includes(`${term}${value}`),
      `${term}: ${value}`
    );
  }

  // The newest visit first, with its recording.
  assert.ok(text.indexOf('today 01:30') < text.indexOf('16 dec 22:15'));
  assert.ok(text.includes('direct or apps · 3m 05s'));
  const recordings = hrefs(html).filter((h) => h.includes('/replay/'));
  assert.deepEqual(recordings, ['https://us.posthog.com/project/777/replay/s1']);
  assert.ok(text.includes('home page0:40 · read 30%'), text);
  assert.ok(html.includes('width:30%'));
  assert.ok(text.includes('→ example.org'));
  assert.ok(text.includes('Hello there4:15 · read 95%'));
  assert.ok(text.includes('copied “the cost of being wrong is small”'));
  // A page that never reported its time.
  assert.ok(text.includes('daily, Dec 2, 2026left at once'));
});

const PLACE_NOTE =
  'an internet address only points to an area; on mobile data it is usually the carrier’s hub, not the person.';

test('visitor: proxycheck’s place wins over a conflicting PostHog city; both are shown beneath', async (t) => {
  connect();
  mockServices(
    t,
    visitorAnswers([
      seenRow({ ...READER, id: ID, ip: TOWN, type: 'Desktop', os: 'Windows' }),
    ])
  );
  const html = await renderVisitor(ID);
  const text = textOf(html);
  assert.ok(html.includes('>windows pc · example near</h1>'), 'title');
  assert.ok(
    text.includes(
      'placeexample near, example near region, india' +
        'posthog says: example city, example region, india (within about 20 km)' +
        'proxycheck says: example near (industrial layout), example near region, india' +
        PLACE_NOTE
    ),
    text
  );
});

test('visitor: on mobile data only the region shows, though proxycheck names a city', async (t) => {
  connect();
  mockServices(t, visitorAnswers([READER_ONE]));
  const html = await renderVisitor(ID);
  const text = textOf(html);
  assert.ok(
    html.includes('>android phone (pixel 9) · example region, city unknown</h1>'),
    'title'
  );
  assert.ok(
    text.includes(
      'placeexample region, india · city unknown' +
        'posthog says: example city, example region, india (within about 20 km)' +
        'proxycheck says: example hub, example region, india' +
        PLACE_NOTE
    ),
    text
  );
});

test('visitor: without proxycheck’s place, PostHog’s city counts only within 50 km', async (t) => {
  const line = { ...READER, id: ID, ip: HOME, type: 'Desktop', os: 'Windows' };
  for (const [radius, place] of [
    [20, 'example city, example region, india'],
    [200, 'example region, india · city unknown'],
    [null, 'example region, india · city unknown'],
  ] as const) {
    connect();
    mockServices(t, visitorAnswers([seenRow({ ...line, radius })]));
    const text = textOf(await renderVisitor(ID));
    const within = radius === null ? '' : ` (within about ${radius} km)`;
    assert.ok(
      text.includes(
        `place${place}posthog says: example city, example region, india${within}${PLACE_NOTE}`
      ),
      `radius ${radius}: ${text}`
    );
    assert.ok(!text.includes('proxycheck says'));
    t.mock.restoreAll();
  }
});

test('visitor: a network cached before places were kept shows only what PostHog says', async (t) => {
  connect();
  const store = new VisitorRedis();
  store.store.set(`visitors:net:${PHONE}`, {
    name: 'example mobile',
    kind: 'mobile',
    asn: 'AS64501',
    org: null,
  });
  setRedis(store);
  mockServices(t, visitorAnswers([READER_ONE]));
  const text = textOf(await renderVisitor(ID));
  assert.ok(
    text.includes(
      'posthog says: example city, example region, india (within about 20 km)' +
        PLACE_NOTE
    ),
    text
  );
  assert.ok(!text.includes('proxycheck says'));
});

test('visitor: sparse facts leave their rows out instead of showing them empty', async (t) => {
  connect();
  const sparse = seenRow({
    id: ID,
    ip: null,
    city: null,
    region: null,
    cc: null,
    country: null,
    zone: null,
    geoZone: null,
    type: null,
    os: null,
    osVersion: null,
    browser: null,
    version: null,
    language: null,
    width: null,
    height: null,
  });
  mockServices(t, visitorAnswers([sparse], []));
  const html = await renderVisitor(ID);
  const text = textOf(html);
  assert.ok(html.includes('>unknown device · somewhere</h1>'));
  for (const term of ['hardware', 'place', 'address', 'language and clock']) {
    assert.ok(!html.includes(`>${term}</dt>`), term);
  }
  assert.ok(!text.includes('says:'));
  assert.ok(!text.includes(PLACE_NOTE));
  assert.ok(text.includes('networkunknown'));
  assert.ok(text.includes('deviceunknown device'));
});

test('visitor: an automated visitor says so and why', async (t) => {
  connect();
  mockServices(t, visitorAnswers([seenRow({ ...FLEET, id: ID })], []));
  const text = textOf(await renderVisitor(ID));
  assert.ok(text.includes('automated'));
  assert.ok(text.includes('clock does not match address'));
});

test('visitor: without a PostHog key it says so; a failed query shows the error line', async (t) => {
  const quiet = mockServices(t, visitorAnswers([READER_ONE]));
  assert.ok((await renderVisitor(ID)).includes(NOT_CONNECTED));
  assert.deepEqual(quiet.sql, []);

  connect();
  mockServices(t, visitorAnswers(500));
  const html = await renderVisitor(ID);
  assert.ok(html.includes(SECTION_ERROR));
  assert.ok(!html.includes('phx_page_test'));
});
