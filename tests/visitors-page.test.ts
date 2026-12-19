// The visitors list at /dashboard/analytics/visitors and one visitor's page at
// /dashboard/analytics/visitors/<id>: who came (the owner's own and automated
// visitors left out unless asked for), a group at a time, and what is known
// about one visitor with each of their visits. PostHog and proxycheck are a
// mocked fetch answering by SQL text and address; the Keystatic reader is
// tests/fakes/reader.ts. Fixtures use example.com and invented public addresses
// (documentation ranges are refused as not public).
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
  ADDRESSES_SQL,
  CHROME_SQL,
  JA4_SQL,
  PERSON_SQL,
  RECORDINGS_SQL,
  SESSIONS_SQL,
  TIMELINE_SQL,
  arrivalsSql,
  linksSql,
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

const HOME = '1.1.1.1';
const PHONE = '1.1.1.2';
const RELAY = '1.1.1.3';
const FAR = '1.1.1.5';
const TOWN = '1.1.1.6';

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
  /** Page views the server counted; with `views: 0` a reader who blocked the script. */
  server?: number;
  postal?: string | null;
  lat?: number | null;
  lon?: number | null;
  /** Where Vercel's edge put the latest server page view. */
  edge?: { city: string; region: string; postal: string; lat: string; lon: string };
  /** The latest server page view's user agent. */
  ua?: string | null;
  /** The earliest server page view; by default 1 Nov when the server saw any. */
  serverFirst?: string;
};

/** One `seen` row, 47 columns, in the query's order (lib/visitors/query.ts). */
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
    or(s.server, 0),
    or(s.views, 2) + or(s.clicks, 1),
    s.edge?.city ?? null,
    s.edge?.region ?? null,
    s.edge?.postal ?? null,
    s.edge?.lat ?? null,
    s.edge?.lon ?? null,
    or(s.lat, null),
    or(s.lon, null),
    // The server saw the same pages the script did.
    or(s.server, 0) > 0 ? or(s.paths, ['/']) : [],
    or(s.ua, null),
    null,
    ['2026-12-18'],
    or(s.postal, null),
    null,
    // The script sent nothing but its page views, leaves and clicks.
    0,
    // `minIf` over no server page view is the epoch.
    or(
      s.serverFirst,
      or(s.server, 0) > 0
        ? '2026-11-01T10:00:00.000000+05:30'
        : '1970-01-01T05:30:00+05:30'
    ),
    NOW,
  ];
}

type Profile = {
  owner?: string;
  kind?: string;
  model?: string;
  platformVersion?: string;
  gpu?: string;
  memory?: number;
  cores?: number;
  languages?: string;
  fp?: string;
  fpConfidence?: number;
  webrtc?: string;
};

/** One `profiles` row: id, owner flag, eleven stored labels, ten device facts, fingerprint, WebRTC addresses, script. */
function profileRow(id: string, p: Profile = {}): unknown[] {
  return [
    id,
    p.owner ?? null,
    p.kind ?? null,
    ...Array(10).fill(null),
    p.model ?? null,
    p.platformVersion ?? null,
    null,
    p.gpu ?? null,
    p.memory ?? null,
    p.cores ?? null,
    p.languages ?? null,
    null,
    null,
    null,
    p.fp ?? null,
    p.fpConfidence ?? null,
    p.webrtc ?? null,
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
    [linksSql('30d'), []],
  ]);
}

type Calls = { sql: string[]; values: unknown[]; batches: unknown[] };

/** RDAP records by address, in its real shape; an address missing here answers 503. */
const RDAP: Record<string, unknown> = {};
/** Reverse DNS names by address; an address missing here has none. */
const PTR: Record<string, string> = {};

/**
 * PostHog by SQL text (a missing entry or a number is that error status),
 * proxycheck by address, RDAP from `RDAP` and reverse DNS from `PTR`.
 */
function mockServices(t: TestContext, answers: Map<string, unknown[][] | number>): Calls {
  const calls: Calls = { sql: [], values: [], batches: [] };
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.hostname === 'us.i.posthog.com') {
      assert.equal(url.pathname, '/batch/');
      calls.batches.push(JSON.parse(String(init.body)));
      return new Response(null, { status: 200 });
    }
    if (url.hostname === 'rdap.org') {
      const record = RDAP[url.pathname.replace('/ip/', '')];
      return record ? Response.json(record) : new Response('busy', { status: 503 });
    }
    if (url.hostname === 'cloudflare-dns.com') {
      const name = url.searchParams.get('name') ?? '';
      const ip = name.replace('.in-addr.arpa', '').split('.').reverse().join('.');
      const host = PTR[ip];
      return Response.json(
        host ? { Status: 0, Answer: [{ type: 12, data: `${host}.` }] } : { Status: 3 }
      );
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

type Params = { range?: string; me?: string; group?: string; seen?: string };

async function renderList(params: Params = {}): Promise<string> {
  const page = await VisitorsPage({ searchParams: Promise.resolve(params) });
  return renderToStaticMarkup(page);
}

async function renderVisitor(id: string, me?: string): Promise<string> {
  const page = await VisitorPage({
    params: Promise.resolve({ id }),
    searchParams: Promise.resolve({ range: '30d', me }),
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

const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;

/** The list row linking to the visitor `id`. */
function rowOf(html: string, id: string): string {
  const row = html.split('<li>').find((li) => li.includes(`/visitors/${id}?`));
  assert.ok(row, `no row for ${id}`);
  return row.slice(0, row.indexOf('</li>'));
}

/** One card's words, from its heading to the end of its section; '' when there is no such card. */
function cardText(html: string, title: string): string {
  const at = html.indexOf(`>${title}</h2>`);
  return at < 0 ? '' : textOf(html.slice(at, html.indexOf('</section>', at)));
}

beforeEach(() => {
  setRedis(null);
  for (const ip of Object.keys(RDAP)) delete RDAP[ip];
  for (const ip of Object.keys(PTR)) delete PTR[ip];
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
  // On mobile data the city proxycheck names is only roughly where they are.
  assert.ok(text.includes('android phone · ≈ example hub'));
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
  request.headers = new Headers({ 'x-vercel-forwarded-for': '2606:4700::7' });
  mockServices(t, listAnswers());

  session.signedIn = false;
  await assert.rejects(renderList({ range: '30d' }), /redirect to sign-in/);
  assert.equal(redis.sets.length, 0);

  session.signedIn = true;
  await renderList({ range: '30d' });
  assert.deepEqual(
    redis.sets.filter((s) => s.key.startsWith('visitors:owner-ip:')),
    [{ key: 'visitors:owner-ip:2606:4700::7', ex: 400 * 86_400 }]
  );
});

test('list: a forged platform address is never written into a key', async (t) => {
  connect();
  const redis = new VisitorRedis();
  setRedis(redis);
  mockServices(t, listAnswers());
  for (const forged of ['2606:4700::1%2F..', '10.0.0.1', 'unknown', 'a:b:c:*']) {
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
    visitor_script: 'ran',
    net_name: 'example line',
    net_kind: 'line',
    net_asn: 'AS64503',
  });
});

/** A reader the server saw twice while the script sent nothing. */
const BLOCKER: Seen = {
  id: 'blocker',
  views: 0,
  clicks: 0,
  server: 2,
  ip: FAR,
  last: '2026-12-18T23:00:00.000000+05:30',
};

test('list: a reader who blocked the script is tagged blocked; ?seen= narrows to what the server or the script saw', async (t) => {
  connect();
  mockServices(
    t,
    listAnswers([
      seenRow(OWNER),
      seenRow({ ...READER, server: 3 }),
      seenRow(BLOCKER),
      seenRow(ABROAD),
      seenRow(FLEET),
    ])
  );
  const html = await renderList({ range: '30d' });
  assert.ok(textOf(rowOf(html, 'blocker')).includes('blocked'));
  assert.ok(!textOf(rowOf(html, 'reader')).includes('blocked'));
  assert.ok(textOf(html).includes('showing everyone · 3 visitors'));

  const lists: [string, string[], string][] = [
    ['blocked', ['blocker'], 'readers who blocked the script · 1 visitor'],
    ['server', ['reader', 'blocker'], 'readers the server saw · 2 visitors'],
    ['script', ['reader', 'abroad'], 'readers the script reported · 2 visitors'],
  ];
  for (const [seen, ids, line] of lists) {
    const list = await renderList({ range: '30d', seen });
    assert.deepEqual(
      rowLinks(list),
      ids.map((id) => `/dashboard/analytics/visitors/${id}?range=30d`),
      seen
    );
    assert.ok(textOf(list).includes(`showing ${line} · show everyone`), textOf(list));
    const links = hrefs(list);
    assert.ok(links.includes('/dashboard/analytics/visitors?range=30d'), 'show everyone');
    assert.ok(
      links.includes(`/dashboard/analytics/visitors?range=30d&me=1&seen=${seen}`),
      'the switch keeps the list'
    );
    assert.ok(links.includes(`?range=7d&seen=${seen}`), 'a range change keeps the list');
  }

  // A group and a list together narrow to both.
  const both = await renderList({
    range: '30d',
    seen: 'server',
    group: 'loyalty:regular',
  });
  assert.deepEqual(rowLinks(both), ['/dashboard/analytics/visitors/reader?range=30d']);
  assert.ok(
    textOf(both).includes('showing regulars, readers the server saw · 1 visitor')
  );

  const forged = await renderList({ range: '30d', seen: "blocked' OR 1" });
  assert.ok(textOf(forged).includes('showing everyone · 3 visitors'));
});

test('list: ?seen= lists only readers seen since the server began counting, and says since when', async (t) => {
  connect();
  mockServices(
    t,
    listAnswers([
      seenRow(OWNER),
      // The server's first page view was the reader's, on 18 Dec.
      seenRow({ ...READER, server: 3, serverFirst: '2026-12-18T20:00:00.000000+05:30' }),
      seenRow({ ...BLOCKER, serverFirst: '2026-12-18T22:00:00.000000+05:30' }),
      // Last seen 16 Dec, before the server counted anyone.
      seenRow(ABROAD),
      seenRow(FLEET),
    ])
  );
  const lists: [string, string[], string][] = [
    ['script', ['reader'], 'readers the script reported since 18 dec · 1 visitor'],
    ['server', ['reader', 'blocker'], 'readers the server saw since 18 dec · 2 visitors'],
    ['blocked', ['blocker'], 'readers who blocked the script since 18 dec · 1 visitor'],
  ];
  for (const [seen, ids, line] of lists) {
    const list = await renderList({ range: '30d', seen });
    assert.deepEqual(
      rowLinks(list),
      ids.map((id) => `/dashboard/analytics/visitors/${id}?range=30d`),
      seen
    );
    assert.ok(textOf(list).includes(`showing ${line} · show everyone`), textOf(list));
  }
  // Everyone is still everyone.
  assert.ok(
    textOf(await renderList({ range: '30d' })).includes('showing everyone · 3 visitors')
  );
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

/** Event rows newest first: [ts, event, session, path, prevPath, prevSeconds, prevDepth, url, copied, webrtcIps]. */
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
  // WebRTC's addresses on the first load of the first visit.
  [
    '2026-12-19T01:30:01.000000+05:30',
    'visitor_network',
    's1',
    '/',
    null,
    null,
    null,
    null,
    null,
    HOME,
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

/** Every person property PostHog holds for the reader, in its JSON. */
const PERSON = {
  device_gpu: 'ANGLE (Qualcomm, Adreno (TM) 740, OpenGL ES 3.2)',
  device_memory_gb: 8,
  device_pixel_ratio: 2.625,
  fp_id: 'fp-reader',
  fp_canvas: '1a2b3c4d',
  prefers_dark: true,
  intl_locale: 'en-IN',
  arrival_ref: '$direct',
  visitor_kind: 'person',
};

const JA4 = 't13d1516h2_8daaf6152771_02713d6af862';

type More = {
  /** null: PostHog holds no person properties. */
  person?: Record<string, unknown> | null;
  addresses?: unknown[][];
  ja4?: unknown[][];
  /** The census over the range, for the links: `seen` and `profiles` rows. */
  census?: { seen: unknown[][]; profiles: unknown[][] };
};

const READER_PROFILE = profileRow(ID, {
  model: 'Pixel 9',
  gpu: 'ANGLE (Qualcomm, Adreno (TM) 740, OpenGL ES 3.2)',
  memory: 8,
  languages: 'en-IN, hi',
  fp: 'fp-reader',
  fpConfidence: 0.4,
});

function visitorAnswers(
  seen: unknown[][] | number,
  profiles: unknown[][] = [READER_PROFILE],
  {
    person = PERSON,
    addresses = [
      [PHONE, '2026-12-16T22:15:00.000000+05:30', '2026-12-19T01:35:00.000000+05:30', 9],
      [HOME, '2026-12-03T10:00:00.000000+05:30', '2026-12-05T10:00:00.000000+05:30', 4],
    ],
    ja4 = [
      [JA4, '2026-12-03T10:00:00.000000+05:30', '2026-12-19T01:30:00.000000+05:30', 6],
    ],
    census = { seen: typeof seen === 'number' ? [] : seen, profiles },
  }: More = {}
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
    [PERSON_SQL, person === null ? [] : [[JSON.stringify(person)]]],
    [ADDRESSES_SQL, addresses],
    [JA4_SQL, ja4],
    [seenSql('30d'), census.seen],
    [profilesSql(), census.profiles],
    [readingSql('30d'), []],
    [arrivalsSql(), []],
    [linksSql('30d'), []],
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
  // The id reaches PostHog as a value only, and only in the visitor's own queries.
  calls.sql.forEach((sql, i) => {
    assert.ok(!sql.includes('nobody-here'), sql);
    if (sql.includes('{id}')) {
      assert.equal(JSON.stringify(calls.values[i]), '{"id":"nobody-here"}', sql);
    } else assert.ok(!JSON.stringify(calls.values[i] ?? null).includes('nobody'), sql);
  });
});

const PLACE_NOTE =
  'an internet address only points to an area; on mobile data it is usually the carrier’s hub, not the person.';

/** A registry's name for its holder, longer than a phone is wide. */
const LONG_ORG =
  'Example Mobile Communications Private Limited, Registered Office, Example Tower, Example Road';

const PHONE_RDAP = {
  name: 'EXAMPLE-MOBILE-NET',
  country: 'IN',
  startAddress: '1.1.1.0',
  endAddress: '1.1.1.127',
  entities: [
    {
      roles: ['registrant'],
      vcardArray: ['vcard', [['fn', {}, 'text', LONG_ORG]]],
    },
  ],
};

const TWIN = 'reader-twin';

test('visitor: who they are, then where, who owns the address, what else, and each visit, in that order', async (t) => {
  connect();
  RDAP[PHONE] = PHONE_RDAP;
  PTR[PHONE] = 'host-2.mobile.example.net';
  const reader = seenRow({
    ...READER,
    sessions: 2,
    days: 2,
    views: 3,
    osVersion: '16',
    version: 158,
    width: 412,
    height: 915,
    postal: '560001',
    lat: 12.9716,
    lon: 77.5946,
    edge: {
      city: 'Example Edge City',
      region: 'Example Edge Region',
      postal: '560002',
      lat: '12.97',
      lon: '77.59',
    },
  });
  // Another id with the same fingerprint on the same address.
  const twin = seenRow({ ...READER, id: TWIN, last: '2026-12-10T10:00:00.000000+05:30' });
  mockServices(
    t,
    visitorAnswers([reader], [READER_PROFILE], {
      census: {
        seen: [reader, twin],
        profiles: [READER_PROFILE, profileRow(TWIN, { fp: 'fp-reader' })],
      },
    })
  );
  const html = await renderVisitor(ID);
  const text = textOf(html);

  // Name and id, under the title.
  assert.ok(html.includes('>android phone (pixel 9) · ≈ example hub</h1>'), 'title');
  assert.ok(text.includes(`${visitorName(ID)} · ${ID}`), 'name and id');
  assert.ok(text.includes('came back'), 'tag');

  const known = cardText(html, 'what we know');
  const facts: [string, string][] = [
    ['device', 'android phone (pixel 9) · android 16 · chrome 158'],
    ['hardware', 'adreno 740 · 8 gb · 412 × 915'],
    ['address', PHONE],
    ['network', 'example mobile · mobile data · AS64501'],
    ['place', '≈ example hub, example region, india'],
    ['language and clock', 'en-in, hi · asia/kolkata'],
    ['first seen', '3 dec, came in direct'],
    ['visits', '2 visits on 2 days · 3 pages'],
  ];
  for (const [term, value] of facts) {
    assert.ok(known.includes(`${term}${value}`), `${term}: ${value} in ${known}`);
  }

  // Each source's place, with a map link where it gave a point.
  const places = cardText(html, 'where the address points');
  for (const words of [
    `posthog${PHONE}example city, example region, india, 560001`,
    '12.9716, 77.5946 · within 20 km',
    `proxycheck${PHONE}example hub, example region, india`,
    `vercel${PHONE}example edge city, example edge region, 560002`,
    '12.97, 77.59',
    PLACE_NOTE,
  ]) {
    assert.ok(places.includes(words), `${words} in ${places}`);
  }
  const maps = hrefs(html).filter((h) => h.startsWith('https://www.openstreetmap.org/'));
  assert.deepEqual(maps, [
    'https://www.openstreetmap.org/?mlat=12.9716&mlon=77.5946#map=11/12.9716/77.5946',
    'https://www.openstreetmap.org/?mlat=12.97&mlon=77.59#map=11/12.97/77.59',
  ]);

  // Who owns the address, the long registry name whole and wrapping.
  const owner = cardText(html, 'who owns the address');
  for (const words of [
    PHONE,
    `organisation${LONG_ORG}`,
    'network nameEXAMPLE-MOBILE-NET',
    'range1.1.1.0–1.1.1.127',
    'countryIN',
    'hostnamehost-2.mobile.example.net',
  ]) {
    assert.ok(owner.includes(words), `${words} in ${owner}`);
  }
  assert.ok(tagWith(html, LONG_ORG).includes('wrap-anywhere'));

  const seenAt = cardText(html, 'addresses seen');
  for (const words of [
    `${PHONE}first 16 dec 22:15 · last today 01:35 · 9 events`,
    `${HOME}first 3 dec 10:00 · last 5 dec 10:00 · 4 events`,
    `tls fingerprints${JA4}first 3 dec 10:00 · last today 01:30 · 6 page loads`,
  ]) {
    assert.ok(seenAt.includes(words), `${words} in ${seenAt}`);
  }

  const same = cardText(html, 'fingerprint');
  assert.ok(same.includes('fp-reader · confidence 0.4'), same);
  assert.ok(
    same.includes(`probably also${visitorName(TWIN)}same fingerprint and address`),
    same
  );
  assert.ok(hrefs(html).includes(`/dashboard/analytics/visitors/${TWIN}?range=30d`));

  // Every property, grouped; only the device group open.
  const rest = cardText(html, 'everything else known');
  for (const words of [
    'device_memory_gb8',
    'device_pixel_ratio2.625',
    'fp_canvas1a2b3c4d',
    'prefers_darktrue',
    'intl_localeen-IN',
    'arrival_ref$direct',
    'visitor_kindperson',
  ]) {
    assert.ok(rest.includes(words), `${words} in ${rest}`);
  }
  assert.equal(count(html, '<details'), 7);
  assert.equal(count(html, '<details open'), 1);
  const open = html.slice(html.indexOf('<details open'));
  assert.ok(
    textOf(open.slice(0, open.indexOf('</summary>'))).includes('device'),
    'the device group is open'
  );

  // The sections, in order.
  const order = [
    '>what we know</h2>',
    '>where the address points</h2>',
    '>who owns the address</h2>',
    '>addresses seen</h2>',
    '>fingerprint</h2>',
    '>everything else known</h2>',
    '>their visits</h2>',
  ].map((heading) => html.indexOf(heading));
  assert.ok(
    order.every((at, i) => at > 0 && (i === 0 || at > order[i - 1])),
    String(order)
  );

  // The newest visit first, with its recording and what WebRTC saw.
  const visits = cardText(html, 'their visits');
  assert.ok(visits.indexOf('today 01:30') < visits.indexOf('16 dec 22:15'), visits);
  assert.ok(visits.includes('direct or apps · 3m 05s'));
  assert.ok(visits.includes(`webrtc saw ${HOME}`));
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

test('visitor: behind a VPN the real address shows, and its owner is marked real', async (t) => {
  connect();
  RDAP[HOME] = {
    name: 'EXAMPLE-BB-NET',
    country: 'IN',
    startAddress: '1.1.1.0',
    endAddress: '1.1.1.255',
    entities: [
      {
        roles: ['registrant'],
        vcardArray: ['vcard', [['fn', {}, 'text', 'Example Broadband Ltd']]],
      },
    ],
  };
  const relayed = seenRow({ ...READER, id: ID, ip: RELAY });
  const profile = profileRow(ID, { webrtc: `${RELAY}, ${HOME}` });
  mockServices(t, visitorAnswers([relayed], [profile]));
  const html = await renderVisitor(ID);
  const known = cardText(html, 'what we know');
  assert.ok(known.includes(`real address${HOME}`), known);
  assert.ok(known.includes(`address${RELAY}`), known);
  assert.ok(
    known.includes(
      'networkexample broadband · home or office line · AS64500 · through icloud private relay'
    ),
    known
  );
  const owner = cardText(html, 'who owns the address');
  assert.ok(owner.includes(`${HOME} · real address`), owner);
  assert.ok(owner.includes('organisationExample Broadband Ltd'), owner);
  // The relay's address has no owner on record: its row is left out.
  assert.ok(!owner.includes(RELAY), owner);
});

test('visitor: proxycheck’s place wins over a conflicting PostHog city; each source is listed', async (t) => {
  connect();
  mockServices(
    t,
    visitorAnswers([
      seenRow({ ...READER, id: ID, ip: TOWN, type: 'Desktop', os: 'Windows' }),
    ])
  );
  const html = await renderVisitor(ID);
  assert.ok(html.includes('>windows pc · example near</h1>'), 'title');
  assert.ok(
    cardText(html, 'what we know').includes(
      'placeexample near, example near region, india'
    )
  );
  const places = cardText(html, 'where the address points');
  assert.ok(places.includes('posthog'), places);
  assert.ok(places.includes('example city, example region, india'), places);
  assert.ok(
    places.includes('example near (industrial layout), example near region, india'),
    places
  );
});

test('visitor: without proxycheck’s place, PostHog’s city counts only within 50 km', async (t) => {
  const line = { ...READER, id: ID, ip: HOME, type: 'Desktop', os: 'Windows' };
  for (const [radius, place] of [
    [20, 'example city, example region, india'],
    [200, '≈ example city, example region, india'],
    [null, '≈ example city, example region, india'],
  ] as const) {
    connect();
    mockServices(t, visitorAnswers([seenRow({ ...line, radius })]));
    const html = await renderVisitor(ID);
    assert.ok(
      cardText(html, 'what we know').includes(`place${place}`),
      `radius ${radius}`
    );
    const places = cardText(html, 'where the address points');
    assert.ok(places.includes('example city, example region, india'), places);
    assert.equal(places.includes('within'), radius !== null, places);
    assert.ok(!places.includes('proxycheck'), places);
    t.mock.restoreAll();
  }
});

test('visitor: a network cached before places were kept lists only PostHog’s place', async (t) => {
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
  const places = cardText(await renderVisitor(ID), 'where the address points');
  assert.ok(places.includes('posthog'), places);
  assert.ok(!places.includes('proxycheck'), places);
});

test('visitor: sparse facts leave their rows and sections out instead of showing them empty', async (t) => {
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
    radius: null,
  });
  mockServices(t, visitorAnswers([sparse], [], { person: null, addresses: [], ja4: [] }));
  const html = await renderVisitor(ID);
  const text = textOf(html);
  assert.ok(html.includes('>unknown device · somewhere</h1>'));
  for (const term of [
    'hardware',
    'place',
    'address',
    'real address',
    'language and clock',
  ]) {
    assert.ok(!html.includes(`>${term}</dt>`), term);
  }
  for (const section of [
    'where the address points',
    'who owns the address',
    'addresses seen',
    'fingerprint',
    'everything else known',
  ]) {
    assert.ok(!html.includes(`>${section}</h2>`), section);
  }
  assert.ok(!text.includes(PLACE_NOTE));
  assert.ok(text.includes('networkunknown'));
  assert.ok(text.includes('deviceunknown device'));
  assert.ok(html.includes('>their visits</h2>'));
});

test('visitor: a failed owner lookup leaves the owner section out and the page whole', async (t) => {
  connect();
  // RDAP answers 503 and reverse DNS has no name for any address.
  mockServices(t, visitorAnswers([READER_ONE]));
  const html = await renderVisitor(ID);
  assert.ok(!html.includes('>who owns the address</h2>'));
  assert.ok(html.includes('>where the address points</h2>'));
  assert.ok(html.includes('>their visits</h2>'));
});

test('visitor: a reader who blocked the script is tagged blocked, its device said once', async (t) => {
  connect();
  const ua =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';
  // The server's page views carry no versions: only the user agent's words.
  const blocked = seenRow({ ...BLOCKER, id: ID, ua, osVersion: null, version: null });
  mockServices(t, visitorAnswers([blocked], []));
  const html = await renderVisitor(ID);
  assert.ok(html.includes('>blocked</span>'));
  const device = html.match(/>device<\/dt><dd[^>]*>([^<]*)<\/dd>/)?.[1] ?? '';
  assert.equal(device, 'windows pc · chrome');
});

test('visitor: a Mac’s system is named macOS with the version its browser hints give', async (t) => {
  connect();
  const mac = seenRow({ ...READER, id: ID, ip: HOME, type: 'Desktop', os: 'Mac OS X' });
  mockServices(t, visitorAnswers([mac], [profileRow(ID, { platformVersion: '26.4.1' })]));
  const known = cardText(await renderVisitor(ID), 'what we know');
  assert.ok(known.includes('macos 26.4.1 · chrome 159'), known);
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
