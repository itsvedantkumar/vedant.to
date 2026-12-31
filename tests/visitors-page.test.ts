// The visitors list at /dashboard/analytics/visitors and one visitor's page at
// /dashboard/analytics/visitors/<id>: who came (readers, by the `visitor_kind`
// decided at the visit; the owner's own only when asked for; quick looks on
// their own list; automated visitors only counted), a group at a time, and
// what is known about one visitor with each of their visits. PostHog, RDAP and
// reverse DNS are a mocked fetch answering by SQL text and address; the
// Keystatic reader is tests/fakes/reader.ts. Fixtures use example.com and
// invented public addresses (documentation ranges are refused as not public).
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
  JA4_SQL,
  PEOPLE_KEYS,
  PERSON_SQL,
  RECORDINGS_SQL,
  SESSIONS_SQL,
  TIMELINE_SQL,
  activitySql,
  arrivalsSql,
  peopleSql,
} = await import('@/lib/visitors/query');
const { visitorName } = await import('@/lib/visitors/labels');
const { clearHogQLCache } = await import('@/lib/posthog/query');

const NOT_CONNECTED = 'analytics isn’t connected yet';
const SECTION_ERROR = 'PostHog didn’t answer, try again in a minute.';
const NOT_FOUND = 'NEXT_HTTP_ERROR_FALLBACK;404';
const NOW = '2026-12-19T02:00:00.000000+05:30';

const HOME = '1.1.1.1';
const PHONE = '1.1.1.2';
const RELAY = '1.1.1.3';
const FAR = '1.1.1.5';
const TOWN = '1.1.1.6';

/** A network as the visit stored it (`net_*`), with proxycheck's place when it gave one. */
type Net = {
  ip: string;
  name: string;
  kind: string;
  asn: string;
  place?: { city: string; region: string; country: string; cc: string };
};

const NETS: Record<string, Net> = {
  [HOME]: { ip: HOME, name: 'example broadband', kind: 'line', asn: 'AS64500' },
  [PHONE]: {
    ip: PHONE,
    name: 'example mobile',
    kind: 'mobile',
    asn: 'AS64501',
    place: { city: 'Example Hub', region: 'Example Region', country: 'India', cc: 'IN' },
  },
  [RELAY]: { ip: RELAY, name: 'icloud private relay', kind: 'vpn', asn: 'AS64502' },
  [FAR]: { ip: FAR, name: 'example line', kind: 'line', asn: 'AS64503' },
  [TOWN]: {
    ip: TOWN,
    name: 'example fibre',
    kind: 'line',
    asn: 'AS64504',
    place: {
      city: 'Example Near (Industrial Layout)',
      region: 'Example Near Region',
      country: 'India',
      cc: 'IN',
    },
  },
};

type Who = {
  id: string;
  /** The stored `visitor_kind`; null: PostHog holds no person for the id. */
  kind?: string | null;
  yourWifi?: boolean;
  first?: string;
  last?: string;
  current?: boolean;
  sessions?: number;
  days?: number;
  views?: number;
  clicks?: number;
  /** The address the visit stored, and so its network; null for none. */
  ip?: string | null;
  /** The real address WebRTC saw behind a VPN, whose network `ip` then holds. */
  realIp?: string;
  city?: string | null;
  region?: string | null;
  cc?: string | null;
  country?: string | null;
  zone?: string | null;
  type?: string | null;
  os?: string | null;
  osVersion?: string | null;
  browser?: string | null;
  version?: number | null;
  languages?: string | null;
  width?: number | null;
  height?: number | null;
  paths?: string[];
  radius?: number | null;
  /** Page views the server counted; with `views: 0` a reader who blocked the script. */
  server?: number;
  postal?: string | null;
  lat?: number | null;
  lon?: number | null;
  /** Where Vercel's edge put the latest server page view. */
  edge?: Partial<
    Record<'city' | 'region' | 'country' | 'postal' | 'lat' | 'lon', string>
  >;
  /** The latest server page view's user agent. */
  ua?: string | null;
  /** The earliest server page view; by default 1 Nov when the server saw any. */
  serverFirst?: string;
  read?: { path: string; seconds: number; depth: number };
  model?: string;
  platformVersion?: string;
  gpu?: string;
  memory?: number;
  fp?: string;
  fpConfidence?: number;
  webrtc?: string;
  /** How they first arrived: PostHog's channel and referring site. */
  channel?: string;
  site?: string;
  /** Person properties beyond these, as PostHog holds them. */
  extra?: Record<string, unknown>;
};

const or = <T>(v: T | undefined, d: T) => (v === undefined ? d : v);

/** One `activitySql` row in the query's column order (lib/visitors/query.ts). */
function activityRow(w: Who): unknown[] {
  const views = or(w.views, 2);
  const clicks = or(w.clicks, 1);
  const server = or(w.server, 0);
  const paths = or(w.paths, ['/']);
  const cur = w.current === false ? 0 : 1;
  const ip = or(w.ip, FAR);
  return [
    w.id,
    or(w.first, '2026-12-03T10:00:00.000000+05:30'),
    or(w.last, '2026-12-18T10:05:00.000000+05:30'),
    cur,
    or(w.days, 1),
    or(w.sessions, 1),
    views,
    clicks,
    server,
    views + clicks,
    paths,
    // The server saw the same pages the script did.
    server > 0 ? paths : [],
    ['2026-12-18'],
    ip ? [ip] : [],
    // `minIf` over no server page view is the epoch.
    or(
      w.serverFirst,
      server > 0 ? '2026-11-01T10:00:00.000000+05:30' : '1970-01-01T05:30:00+05:30'
    ),
    w.read ? [[w.read.path], [w.read.seconds]] : [[], []],
    w.read ? [[w.read.path], [w.read.depth]] : [[], []],
    views > 0 ? [[cur * 100000 + 5], [views]] : [[], []],
    cur ? paths : [],
    [[], []],
    [[], []],
    '2026-12-19',
    2,
    NOW,
  ];
}

/** Every person property PostHog holds for a visitor, nulls left out. */
function propsOf(w: Who): Record<string, unknown> {
  const ip = or(w.ip, FAR);
  const net = ip ? NETS[w.realIp ?? ip] : undefined;
  const via = w.realIp && ip ? NETS[ip] : undefined;
  const props: Record<string, unknown> = {
    visitor_kind: or(w.kind, 'reader'),
    your_wifi: w.yourWifi,
    net_ip: ip,
    net_name: net?.name,
    net_kind: net?.kind,
    net_asn: net?.asn,
    net_city: net?.place?.city,
    net_region: net?.place?.region,
    net_country: net?.place?.country,
    net_cc: net?.place?.cc,
    via_name: via?.name,
    via_kind: via?.kind,
    real_ip: w.realIp,
    $raw_user_agent: w.ua,
    $device_type: or(w.type, 'Desktop'),
    $os: or(w.os, 'Windows'),
    $os_version: or(w.osVersion, '10'),
    $browser: or(w.browser, 'Chrome'),
    $browser_version: or(w.version, 159),
    $screen_width: or(w.width, 1920),
    $screen_height: or(w.height, 1080),
    $geoip_city_name: or(w.city, 'Example City'),
    $geoip_subdivision_1_name: or(w.region, 'Example Region'),
    $geoip_country_code: or(w.cc, 'IN'),
    $geoip_country_name: or(w.country, 'India'),
    $geoip_accuracy_radius: or(w.radius, 20),
    $geoip_postal_code: w.postal,
    $geoip_latitude: w.lat,
    $geoip_longitude: w.lon,
    edge_city: w.edge?.city,
    edge_region: w.edge?.region,
    edge_country: w.edge?.country,
    edge_postal: w.edge?.postal,
    edge_lat: w.edge?.lat,
    edge_lon: w.edge?.lon,
    intl_zone: or(w.zone, 'Asia/Kolkata'),
    languages: or(w.languages, 'en-IN'),
    device_model: w.model,
    device_platform_version: w.platformVersion,
    device_gpu: w.gpu,
    device_memory_gb: w.memory,
    fp_id: w.fp,
    fp_confidence: w.fpConfidence,
    webrtc_ips: w.webrtc,
    ...w.extra,
  };
  return Object.fromEntries(
    Object.entries(props).filter(([, v]) => v !== null && v !== undefined)
  );
}

/** One `peopleSql` row: `[id, …PEOPLE_KEYS]`. */
function personRow(w: Who): unknown[] {
  const props = propsOf(w);
  return [w.id, ...PEOPLE_KEYS.map((k) => props[k] ?? null)];
}

/** One `arrivalsSql` row: one visit in the fixtures' bucket. */
function arrivalRow(w: Who): unknown[] {
  const channel = w.channel ?? 'Direct';
  const key = (w.current === false ? 0 : 100000) + 5;
  return [
    w.id,
    channel,
    w.site ?? null,
    60,
    [[key], [1]],
    [[key], [60]],
    [[`${channel}\n${w.site ?? '$direct'}`], [1]],
  ];
}

/** The read's three answers over the 30-day range for these visitors. */
function readAnswers(visitors: Who[] | number): [string, unknown[][] | number][] {
  if (typeof visitors === 'number') {
    return [
      [activitySql('30d'), visitors],
      [peopleSql('30d'), visitors],
      [arrivalsSql('30d'), visitors],
    ];
  }
  return [
    [activitySql('30d'), visitors.map(activityRow)],
    [peopleSql('30d'), visitors.filter((w) => w.kind !== null).map(personRow)],
    [arrivalsSql('30d'), visitors.map(arrivalRow)],
  ];
}

/** A one-view visit of a few seconds that the visit labelled automated. */
const FLEET: Who = {
  id: 'fleet',
  kind: 'automated',
  first: '2026-12-18T10:00:00.000000+05:30',
  last: '2026-12-18T10:00:08.000000+05:30',
  views: 1,
  clicks: 0,
  version: 146,
};

const OWNER: Who = {
  id: 'owner',
  kind: 'you',
  ip: HOME,
  os: 'Mac OS X',
  // Vercel agrees with PostHog: the city is known.
  edge: { city: 'Example City', country: 'IN' },
  last: '2026-12-19T01:00:00.000000+05:30',
};
const READER: Who = {
  id: 'reader',
  ip: PHONE,
  type: 'Mobile',
  os: 'Android',
  days: 4,
  sessions: 5,
  views: 36,
  last: '2026-12-19T00:00:00.000000+05:30',
  paths: ['/', '/blog/hello'],
  read: { path: '/blog/hello', seconds: 95, depth: 0.95 },
  channel: 'Organic Search',
  site: 'www.example.com',
  // Vercel agrees with proxycheck, not PostHog.
  edge: { city: 'Example Hub', country: 'IN' },
};
const ABROAD: Who = {
  id: 'abroad',
  ip: RELAY,
  type: 'Mobile',
  os: 'iOS',
  city: 'Example Town',
  cc: 'US',
  country: 'United States',
  last: '2026-12-16T09:00:00.000000+05:30',
  paths: ['/daily/d1'],
  channel: 'Organic Social',
  site: 'social.example.com',
};
const GLANCE: Who = {
  id: 'glance',
  kind: 'quick look',
  views: 1,
  clicks: 0,
  last: '2026-12-18T23:30:00.000000+05:30',
};

/** Everyone the list's read sees on the 30-day range. */
function listAnswers(
  visitors: Who[] | number = [OWNER, READER, ABROAD, FLEET, GLANCE]
): Map<string, unknown[][] | number> {
  return new Map(readAnswers(visitors));
}

type Calls = { sql: string[]; values: unknown[]; batches: unknown[] };

/** RDAP records by address, in its real shape; an address missing here answers 503. */
const RDAP: Record<string, unknown> = {};
/** Reverse DNS names by address; an address missing here has none. */
const PTR: Record<string, string> = {};

/**
 * PostHog by SQL text (a missing entry or a number is that error status),
 * capture batches with `batchStatus`, RDAP from `RDAP` and reverse DNS from
 * `PTR`. Starts from an empty one-minute cache. Nothing else is asked: the
 * network was stored at the visit.
 */
function mockServices(
  t: TestContext,
  answers: Map<string, unknown[][] | number>,
  batchStatus = 200
): Calls {
  clearHogQLCache();
  const calls: Calls = { sql: [], values: [], batches: [] };
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.hostname === 'us.i.posthog.com') {
      assert.equal(url.pathname, '/batch/');
      calls.batches.push(JSON.parse(String(init.body)));
      return new Response(null, { status: batchStatus });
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
    assert.equal(url.hostname, 'us.posthog.com', `asked ${url.hostname}`);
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

type Params = {
  range?: string;
  me?: string;
  group?: string;
  seen?: string;
  kind?: string;
};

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

/** The class of the tag pill saying `words`; null when there is none. */
function tagClassOf(html: string, words: string): string | null {
  const end = html.indexOf(`">${words}</span>`);
  if (end < 0) return null;
  return html.slice(html.lastIndexOf('<span class="', end) + '<span class="'.length, end);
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

test('list: readers only, newest first, each row saying who, where, how and what they read', async (t) => {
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
  // Abroad: the country is named, the relay is named without its kind. Only
  // PostHog names a city: roughly there.
  assert.ok(text.includes('iphone · ≈ example town, us'));
  assert.ok(
    text.includes('icloud private relay · social.example.com · 1 visit · 2 pages')
  );
  assert.ok(text.includes('read daily, Dec 2, 2026'));
  assert.ok(text.includes('16 dec'));
  // The owner's, the automated visitor and the quick look are only counted.
  assert.ok(!text.includes('mac · '));
  for (const id of ['fleet', 'glance', 'owner']) {
    assert.ok(!html.includes(`/visitors/${id}?`), id);
  }
  assert.ok(
    text.includes(
      '2 readers · 1 quick look · left out: 1 visitor that was you · 1 automated'
    ),
    text
  );
  const toggle = tagWith(html, 'role="switch"');
  assert.ok(toggle.includes('aria-checked="false"'), toggle);
  assert.ok(text.includes('include mine'));
  assert.ok(hrefs(html).includes('/dashboard/analytics/visitors?range=30d&me=1'));
  assert.ok(hrefs(html).includes('/dashboard/analytics/visitors?range=30d&kind=quick'));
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
  assert.ok(tagClassOf(rowOf(html, 'owner'), 'you')?.includes('text-blue-600'));
  assert.ok(text.includes('example broadband · home or office line · direct'));
  assert.ok(
    text.includes(
      '2 readers · 1 quick look · including 1 visitor that was you · left out: 1 automated'
    ),
    text
  );
  assert.ok(text.includes('leave mine out'));
  assert.ok(tagWith(html, 'role="switch"').includes('aria-checked="true"'));
  assert.ok(hrefs(html).includes('/dashboard/analytics/visitors?range=30d'));
});

test('list: a reader on an address the owner used is tagged your wifi in the owner’s accent, and counted', async (t) => {
  connect();
  mockServices(
    t,
    listAnswers([OWNER, { ...READER, yourWifi: true, ip: HOME }, ABROAD, FLEET])
  );
  const html = await renderList({ range: '30d' });
  const row = rowOf(html, 'reader');
  const tone = tagClassOf(row, 'your wifi');
  assert.ok(tone?.includes('text-blue-600'), row);
  // One tag only: your wifi wins over regular.
  assert.equal(tagClassOf(row, 'regular'), null);
  assert.ok(textOf(html).includes('showing everyone · 2 visitors'));
  assert.ok(!textOf(html).includes('probably you'));
});

test('list: ?kind=quick lists the quick looks alone, kept across ranges, and show everyone goes back', async (t) => {
  connect();
  const second: Who = {
    ...GLANCE,
    id: 'glance-2',
    last: '2026-12-18T22:00:00.000000+05:30',
  };
  const unlabelled: Who = {
    id: 'new',
    kind: null,
    last: '2026-12-19T01:30:00.000000+05:30',
  };
  mockServices(t, listAnswers([OWNER, READER, GLANCE, second, unlabelled, FLEET]));
  const html = await renderList({ range: '30d', kind: 'quick' });
  const text = textOf(html);
  assert.deepEqual(rowLinks(html), [
    '/dashboard/analytics/visitors/glance?range=30d',
    '/dashboard/analytics/visitors/glance-2?range=30d',
  ]);
  assert.ok(text.includes('showing quick looks · 2 visitors · show everyone'), text);
  const links = hrefs(html);
  assert.ok(links.includes('/dashboard/analytics/visitors?range=30d'), 'show everyone');
  assert.ok(links.includes('?range=7d&kind=quick'), 'a range change keeps the list');
  // Readers, with the quick looks and the unlabelled id said in the line.
  const readers = textOf(await renderList({ range: '30d' }));
  assert.ok(readers.includes('showing everyone · 1 visitor'), readers);
  assert.ok(
    readers.includes(
      '1 reader · 2 quick looks · left out: 1 visitor that was you · 1 automated · 1 not labelled yet'
    ),
    readers
  );

  const forged = textOf(await renderList({ range: '30d', kind: "quick' OR 1" }));
  assert.ok(forged.includes('showing everyone · 1 visitor'), forged);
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
    redis.sets.filter((s) => s.key.startsWith('visitors:owner-line:')),
    [{ key: 'visitors:owner-line:2606:4700::7', ex: 7 * 86_400 }]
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
    redis.sets.filter((s) => s.key.startsWith('visitors:owner-line:')),
    []
  );
});

test('list: the groups are saved to PostHog in one batch before the page answers, never a label decided at the visit', async (t) => {
  connect();
  process.env.NEXT_PUBLIC_POSTHOG_KEY = 'phc_list_test';
  // Ids no other test saves, so nothing is remembered as sent already.
  const calls = mockServices(
    t,
    listAnswers([
      { ...READER, id: 'list-save-1' },
      { ...FLEET, id: 'list-save-2', extra: { visitor_loyalty: 'first-time' } },
    ])
  );
  await renderList({ range: '30d' });
  assert.equal(calls.batches.length, 1);
  const { api_key, batch } = calls.batches[0] as {
    api_key: string;
    batch: { properties: { distinct_id: string; $set: Record<string, string> } }[];
  };
  assert.equal(api_key, 'phc_list_test');
  const sets = new Map(batch.map((b) => [b.properties.distinct_id, b.properties.$set]));
  assert.deepEqual(sets.get('list-save-1'), {
    visitor_loyalty: 'regular',
    visitor_reads: 'blog',
    visitor_depth: 'end',
    visitor_source: 'search',
  });
  // Its loyalty is stored already: only what changed is sent.
  assert.deepEqual(sets.get('list-save-2'), {
    visitor_reads: 'home',
    visitor_depth: 'glance',
    visitor_source: 'direct or apps',
  });
});

test('list: a failed save of the groups leaves the list as it is', async (t) => {
  connect();
  process.env.NEXT_PUBLIC_POSTHOG_KEY = 'phc_list_test';
  t.mock.method(console, 'error', () => {});
  const calls = mockServices(
    t,
    listAnswers([
      { ...READER, id: 'unsaved-reader' },
      { ...ABROAD, id: 'unsaved-abroad' },
    ]),
    503
  );
  const html = await renderList({ range: '30d' });
  assert.equal(calls.batches.length, 1);
  assert.ok(textOf(html).includes('showing everyone · 2 visitors'));
  assert.ok(!html.includes(SECTION_ERROR));
});

/** A reader the server saw twice while the script sent nothing. */
const BLOCKER: Who = {
  id: 'blocker',
  views: 0,
  clicks: 0,
  server: 2,
  ip: FAR,
  last: '2026-12-18T23:00:00.000000+05:30',
};

test('list: a reader who blocked the script is tagged blocked; ?seen= narrows to what the server or the script saw', async (t) => {
  connect();
  mockServices(t, listAnswers([OWNER, { ...READER, server: 3 }, BLOCKER, ABROAD, FLEET]));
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

test('list: a browser whose page script reported is never called blocked, even without its events', async (t) => {
  connect();
  // The server saw it; its report came, its events did not reach PostHog.
  const reported: Who = { ...BLOCKER, extra: { scripted: true } };
  mockServices(t, listAnswers([reported]));
  const html = await renderList({ range: '30d' });
  assert.ok(!textOf(rowOf(html, 'blocker')).includes('blocked'));
});

test('list: ?seen= lists only readers seen since the server began counting, and says since when', async (t) => {
  connect();
  mockServices(
    t,
    listAnswers([
      OWNER,
      // The server's first page view was the reader's, on 18 Dec.
      { ...READER, server: 3, serverFirst: '2026-12-18T20:00:00.000000+05:30' },
      { ...BLOCKER, serverFirst: '2026-12-18T22:00:00.000000+05:30' },
      // Last seen 16 Dec, before the server counted anyone.
      ABROAD,
      FLEET,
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
  const many = Array.from({ length: 201 }, (_, i) => ({
    id: `v${i}`,
    last: `2026-12-18T10:${String(i % 60).padStart(2, '0')}:00.000000+05:30`,
  }));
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

test('list: a failed read shows the error line, never the key', async (t) => {
  connect();
  t.mock.method(console, 'error', () => {});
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

/** Person properties the browser sent that no column of the read holds. */
const MORE_PROPS = {
  device_pixel_ratio: 2.625,
  fp_canvas: '1a2b3c4d',
  prefers_dark: true,
  intl_locale: 'en-IN',
  arrival_ref: '$direct',
};

const JA4 = 't13d1516h2_8daaf6152771_02713d6af862';

/** The reader as their own page knows them. */
const READER_ONE: Who = {
  ...READER,
  sessions: 2,
  days: 2,
  views: 3,
  osVersion: '16',
  version: 158,
  width: 412,
  height: 915,
  model: 'Pixel 9',
  gpu: 'ANGLE (Qualcomm, Adreno (TM) 740, OpenGL ES 3.2)',
  memory: 8,
  languages: 'en-IN, hi',
  fp: 'fp-reader',
  fpConfidence: 0.4,
  extra: MORE_PROPS,
};

type More = {
  /** The visitor's person properties; null: PostHog holds none. */
  person?: Record<string, unknown> | null;
  addresses?: unknown[][];
  ja4?: unknown[][];
  /** The range's visitors, for the links; a number fails the read with that status. */
  range?: Who[] | number;
};

/**
 * One visitor's queries (`who` null: PostHog has no activity for the id, a
 * number: its activity query fails), and the range's read beside them.
 */
function visitorAnswers(
  who: Who | null | number,
  {
    person = who !== null && typeof who === 'object' ? propsOf(who) : null,
    addresses = [
      [PHONE, '2026-12-16T22:15:00.000000+05:30', '2026-12-19T01:35:00.000000+05:30', 9],
      [HOME, '2026-12-03T10:00:00.000000+05:30', '2026-12-05T10:00:00.000000+05:30', 4],
    ],
    ja4 = [
      [JA4, '2026-12-03T10:00:00.000000+05:30', '2026-12-19T01:30:00.000000+05:30', 6],
    ],
    range = who !== null && typeof who === 'object' ? [who] : [],
  }: More = {}
): Map<string, unknown[][] | number> {
  return new Map<string, unknown[][] | number>([
    [
      activitySql('30d', 'one'),
      typeof who === 'number' ? who : who === null ? [] : [activityRow(who)],
    ],
    [PERSON_SQL, person === null ? [] : [[JSON.stringify(person)]]],
    [TIMELINE_SQL, TIMELINE],
    [
      SESSIONS_SQL,
      [['s1', '2026-12-19T01:30:00.000000+05:30', 185, 'Direct', '$direct']],
    ],
    [RECORDINGS_SQL, [['s1']]],
    [ADDRESSES_SQL, addresses],
    [JA4_SQL, ja4],
    ...readAnswers(range),
  ]);
}

test('visitor: signed out, the page checks the session and asks PostHog nothing', async (t) => {
  connect();
  const calls = mockServices(t, visitorAnswers(READER_ONE));
  session.signedIn = false;
  await assert.rejects(renderVisitor(ID), /redirect to sign-in/);
  assert.deepEqual(session.checked, [`/dashboard/analytics/visitors/${ID}`]);
  assert.deepEqual(calls.sql, []);
});

test('visitor: a malformed id is not found and asks PostHog nothing', async (t) => {
  connect();
  const calls = mockServices(t, visitorAnswers(READER_ONE));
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
  const calls = mockServices(t, visitorAnswers(null));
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

test('visitor: place, device, network and arrival first, then where, who owns the address, what else, and each visit', async (t) => {
  connect();
  RDAP[PHONE] = PHONE_RDAP;
  PTR[PHONE] = 'host-2.mobile.example.net';
  const reader: Who = {
    ...READER_ONE,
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
  };
  // Another id with the same fingerprint on the same address.
  const twin: Who = {
    ...READER,
    id: TWIN,
    last: '2026-12-10T10:00:00.000000+05:30',
    fp: 'fp-reader',
  };
  mockServices(t, visitorAnswers(reader, { range: [reader, twin] }));
  const html = await renderVisitor(ID);
  const text = textOf(html);

  // Name and id, under the title.
  // PostHog's and Vercel's points are 1 km apart: their city, roughly, on mobile data.
  assert.ok(html.includes('>android phone (pixel 9) · ≈ example city</h1>'), 'title');
  assert.ok(text.includes(`${visitorName(ID)} · ${ID}`), 'name and id');
  assert.ok(text.includes('came back'), 'tag');

  const known = cardText(html, 'what we know');
  const facts: [string, string][] = [
    ['place', '≈ example city, example region, india'],
    ['device', 'android phone (pixel 9) · android 16 · chrome 158'],
    ['network', 'example mobile · mobile data · AS64501'],
    ['first seen', '3 dec, came in direct'],
    ['hardware', 'adreno 740 · 8 gb · 412 × 915'],
    ['address', PHONE],
    ['language and clock', 'en-in, hi · asia/kolkata'],
    ['visits', '2 visits on 2 days · 3 pages'],
  ];
  // In that order: the four a person is recognised by first.
  let from = 0;
  for (const [term, value] of facts) {
    const at = known.indexOf(`${term}${value}`, from);
    assert.ok(at >= 0, `${term}: ${value} after ${from} in ${known}`);
    from = at;
  }

  // Each source's place, behind one closed tap, with a map link where it gave a point.
  const where = html.slice(html.indexOf('>where the address points</h2>'));
  const sources = where.slice(0, where.indexOf('</section>'));
  assert.ok(sources.includes('<details'), sources);
  assert.ok(!sources.includes('<details open'), sources);
  const places = textOf(sources);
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
    'visitor_kindreader',
    'net_kindmobile',
  ]) {
    assert.ok(rest.includes(words), `${words} in ${rest}`);
  }
  // Eight property groups and the place sources.
  assert.equal(count(html, '<details'), 9);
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

test('visitor: a reader whose old labels still say it was the owner is shown as the reader it is (19 Dec)', async (t) => {
  connect();
  // Stored at the visit as a reader; the census of before wrote `visitor_mine`
  // and the browser the test-user flag. Neither decides anything any more.
  const stale: Who = {
    ...READER_ONE,
    days: 1,
    extra: { visitor_mine: 'you', $internal_or_test_user: 'true' },
  };
  mockServices(t, visitorAnswers(stale));
  const html = await renderVisitor(ID);
  assert.equal(tagClassOf(html, 'you'), null);
  assert.equal(tagClassOf(html, 'your wifi'), null);
  assert.equal(tagClassOf(html, 'automated'), null);

  mockServices(t, listAnswers([stale]));
  const list = await renderList({ range: '30d' });
  assert.deepEqual(rowLinks(list), ['/dashboard/analytics/visitors/reader?range=30d']);
  assert.ok(textOf(list).includes('nothing left out.'));
});

test('visitor: the owner’s own browser is tagged you, another on his line your wifi', async (t) => {
  connect();
  mockServices(t, visitorAnswers({ ...READER_ONE, kind: 'you' }));
  assert.ok(tagClassOf(await renderVisitor(ID), 'you')?.includes('text-blue-600'));

  mockServices(t, visitorAnswers({ ...READER_ONE, yourWifi: true }));
  assert.ok(tagClassOf(await renderVisitor(ID), 'your wifi')?.includes('text-blue-600'));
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
  const relayed: Who = {
    ...READER,
    ip: RELAY,
    realIp: HOME,
    webrtc: `${RELAY}, ${HOME}`,
  };
  mockServices(t, visitorAnswers(relayed));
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

test('visitor: the city two sources agree on wins over a third; each source is listed', async (t) => {
  connect();
  mockServices(
    t,
    visitorAnswers({
      ...READER,
      ip: TOWN,
      type: 'Desktop',
      os: 'Windows',
      edge: { city: 'Example Near', country: 'IN' },
    })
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

test('visitor: a city two sources name is known; one only one names is roughly there', async (t) => {
  const line: Who = { ...READER, ip: HOME, type: 'Desktop', os: 'Windows', edge: {} };
  for (const [edge, radius, place] of [
    [{ city: 'Example City', country: 'IN' }, 20, 'example city, example region, india'],
    [{}, 20, '≈ example city, example region, india'],
    [{}, null, '≈ example city, example region, india'],
  ] as const) {
    connect();
    mockServices(t, visitorAnswers({ ...line, edge, radius }));
    const html = await renderVisitor(ID);
    assert.ok(
      cardText(html, 'what we know').includes(`place${place}`),
      JSON.stringify(edge)
    );
    const places = cardText(html, 'where the address points');
    assert.ok(places.includes('example city, example region, india'), places);
    // PostHog's radius is shown under its source only when it gave one.
    assert.equal(places.includes('within'), radius !== null, places);
    assert.ok(!places.includes('proxycheck'), places);
    t.mock.restoreAll();
  }
});

test('visitor: sparse facts leave their rows and sections out instead of showing them empty', async (t) => {
  connect();
  const sparse: Who = { id: ID, kind: null, ip: null };
  mockServices(t, visitorAnswers(sparse, { person: null, addresses: [], ja4: [] }));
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
  mockServices(t, visitorAnswers(READER_ONE));
  const html = await renderVisitor(ID);
  assert.ok(!html.includes('>who owns the address</h2>'));
  assert.ok(html.includes('>where the address points</h2>'));
  assert.ok(html.includes('>their visits</h2>'));
});

test('visitor: a failed read of the range costs only the links', async (t) => {
  connect();
  t.mock.method(console, 'error', () => {});
  mockServices(t, visitorAnswers(READER_ONE, { range: 500 }));
  const html = await renderVisitor(ID);
  assert.ok(!html.includes(SECTION_ERROR));
  assert.ok(html.includes('>what we know</h2>'));
  assert.ok(!textOf(html).includes('probably also'));
});

test('visitor: a reader who blocked the script is tagged blocked, its device said once', async (t) => {
  connect();
  const ua =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';
  // PostHog's own device words never came: only the user agent's.
  const blocked: Who = {
    ...BLOCKER,
    id: ID,
    ua,
    type: null,
    os: null,
    osVersion: null,
    browser: null,
    version: null,
  };
  mockServices(t, visitorAnswers(blocked));
  const html = await renderVisitor(ID);
  assert.ok(html.includes('>blocked</span>'));
  const device = html.match(/>device<\/dt><dd[^>]*>([^<]*)<\/dd>/)?.[1] ?? '';
  assert.equal(device, 'windows pc · chrome');
});

test('visitor: a Mac’s system is named macOS with the version its browser hints give', async (t) => {
  connect();
  mockServices(
    t,
    visitorAnswers({
      ...READER,
      ip: HOME,
      type: 'Desktop',
      os: 'Mac OS X',
      platformVersion: '26.4.1',
    })
  );
  const known = cardText(await renderVisitor(ID), 'what we know');
  assert.ok(known.includes('macos 26.4.1 · chrome 159'), known);
});

test('visitor: an automated visitor says so, with no reason line', async (t) => {
  connect();
  mockServices(t, visitorAnswers({ ...FLEET, id: ID }));
  const html = await renderVisitor(ID);
  assert.ok(tagClassOf(html, 'automated'), 'the automated tag');
  // Title, tag, then name and id: no line on why.
  const head = textOf(html.slice(0, html.indexOf('>what we know</h2>')));
  assert.equal(
    head.slice(0, head.lastIndexOf(ID) + ID.length),
    `windows pc · ≈ example cityautomated${visitorName(ID)} · ${ID}`
  );
});

test('visitor: without a PostHog key it says so; a failed query shows the error line', async (t) => {
  const quiet = mockServices(t, visitorAnswers(READER_ONE));
  assert.ok((await renderVisitor(ID)).includes(NOT_CONNECTED));
  assert.deepEqual(quiet.sql, []);

  connect();
  t.mock.method(console, 'error', () => {});
  mockServices(t, visitorAnswers(500));
  const html = await renderVisitor(ID);
  assert.ok(html.includes(SECTION_ERROR));
  assert.ok(!html.includes('phx_page_test'));
});
