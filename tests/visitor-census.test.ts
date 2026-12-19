// lib/visitors/census.ts against faked PostHog and proxycheck answers: who is
// the owner, who is probably the owner, who is automated and which of those
// the stored labels do not know yet; the labels it saves back; and one
// visitor's page with its visits built from a recorded event list. Fixtures use
// example.com and invented public addresses only (documentation ranges are
// refused as not public).
import { afterEach, beforeEach, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { stub } from '@/tests/alias-hook.mjs';
import { setRedis } from '@/tests/fakes/redis';
import { VisitorRedis } from '@/tests/helpers/fake-visitor-redis';

stub('@/lib/redis', '@/tests/fakes/redis');

// Dynamic: the stub has to be in place before lib/visitors/network loads.
const { audienceOf, fetchVisitor, saveLabels, takeCensus } =
  await import('@/lib/visitors/census');
const {
  CHROME_SQL,
  RECORDINGS_SQL,
  SESSIONS_SQL,
  TIMELINE_SQL,
  arrivalsSql,
  linksSql,
  profilesSql,
  readingSql,
  seenSql,
} = await import('@/lib/visitors/query');

const ENV = { key: 'phx_test_key_123', projectId: '4242' };
const NOW = '2026-12-19T02:00:00.000000+05:30';
/** The site's pages (lib/dashboard/page-titles.ts `sitePages`). */
const PAGES: ReadonlySet<string> = new Set(['/', '/blog', '/blog/a', '/quotes']);

const HOME = '1.1.1.1';
const PHONE = '1.1.1.2';
const RELAY = '1.1.1.3';
const ODD = '1.1.1.4';
const FAR = '1.1.1.5';

/** proxycheck v3 entries by address, in its real shape. */
const NETS: Record<string, unknown> = {
  [HOME]: {
    network: {
      asn: 'AS64500',
      provider: 'Example Broadband Ltd',
      organisation: null,
      type: 'Business',
    },
    detections: { vpn: false, proxy: false, tor: false, hosting: false },
    operator: null,
  },
  [PHONE]: {
    network: {
      asn: 'AS64501',
      provider: 'Example Mobile',
      organisation: null,
      type: 'Wireless',
    },
    detections: { vpn: false, proxy: false, tor: false, hosting: false },
    operator: null,
  },
  [RELAY]: {
    network: {
      asn: 'AS64502',
      provider: 'Example CDN',
      organisation: null,
      type: 'Hosting',
    },
    detections: { vpn: true, proxy: false, tor: false, hosting: true },
    operator: { name: 'iCloud' },
  },
  [ODD]: {
    network: { asn: null, provider: null, organisation: null, type: null },
    detections: { vpn: false, proxy: false, tor: false, hosting: false },
    operator: null,
  },
  [FAR]: {
    network: {
      asn: 'AS64503',
      provider: 'Example Line',
      organisation: null,
      type: 'Residential',
    },
    detections: { vpn: false, proxy: false, tor: false, hosting: false },
    operator: null,
  },
};

type Seen = {
  id: string;
  first?: string;
  last?: string;
  current?: number;
  days?: number;
  views?: number;
  clicks?: number;
  ip?: string | null;
  zone?: string;
  geoZone?: string;
  version?: number;
  traffic?: string;
  paths?: string[];
  shared?: string[];
  /** The server's page views, the script's page views, leaves and clicks. */
  serverViews?: number;
  browserEvents?: number;
  /** 1 when the script sent anything else (its facts, from a background tab). */
  scriptElse?: number;
  serverPaths?: string[];
  os?: string | null;
  deviceType?: string | null;
  browser?: string | null;
  osVersion?: string;
  ua?: string | null;
  navigated?: string | null;
  dayList?: string[];
  /** The earliest server page view; by default 1 Nov when the server saw any. */
  serverFirst?: string;
};

/** ClickHouse's `minIf` over no rows: the epoch, in the project's zone. */
const NO_SERVER_VIEW = '1970-01-01T05:30:00+05:30';

/** One `seen` row, 48 columns, in the query's order. */
function seenRow(s: Seen): unknown[] {
  const views = s.views ?? 2;
  const clicks = s.clicks ?? 1;
  return [
    s.id,
    s.first ?? '2026-12-18T10:00:00.000000+05:30',
    s.last ?? '2026-12-18T10:05:00.000000+05:30',
    s.current ?? 1,
    1,
    s.days ?? 1,
    s.views ?? 2,
    s.clicks ?? 1,
    s.ip === undefined ? FAR : s.ip,
    'Example City',
    'Example Region',
    'IN',
    'India',
    s.geoZone ?? 'Asia/Kolkata',
    s.zone ?? 'Asia/Kolkata',
    s.deviceType === undefined ? 'Desktop' : s.deviceType,
    null,
    s.os === undefined ? 'Windows' : s.os,
    s.osVersion ?? '10',
    s.browser === undefined ? 'Chrome' : s.browser,
    s.version ?? 159,
    'en-IN',
    1920,
    1080,
    null,
    s.traffic ?? 'Regular',
    '',
    s.paths ?? ['/'],
    s.shared ?? [],
    20,
    s.serverViews ?? 0,
    s.browserEvents ?? views + clicks,
    'Example Edge City',
    'Example Edge Region',
    '560001',
    '12.97',
    '77.59',
    12.9,
    77.6,
    s.serverPaths ?? [],
    s.ua ?? null,
    s.navigated ?? null,
    s.dayList ?? ['2026-12-18'],
    '560002',
    'IN',
    s.scriptElse ?? 0,
    s.serverFirst ??
      ((s.serverViews ?? 0) > 0 ? '2026-11-01T10:00:00.000000+05:30' : NO_SERVER_VIEW),
    NOW,
  ];
}

/** One `profiles` row: owner flag, then the stored labels by name. */
function profileRow(
  id: string,
  owner: string | null,
  labels: Record<string, string> = {},
  more: { fpId?: string; webrtc?: string; platformVersion?: string } = {}
): unknown[] {
  const names = [
    'visitor_kind',
    'visitor_why',
    'visitor_mine',
    'visitor_loyalty',
    'visitor_reads',
    'visitor_depth',
    'visitor_source',
    'net_name',
    'net_kind',
    'net_asn',
    'net_org',
  ];
  return [
    id,
    owner,
    ...names.map((n) => labels[n] ?? null),
    'Pixel 9',
    more.platformVersion ?? '15.0',
    'arm 64',
    'Example GPU',
    8,
    8,
    'en-IN, hi',
    '4g',
    null,
    null,
    more.fpId ?? null,
    more.fpId ? 0.4 : null,
    more.webrtc ?? null,
    labels.visitor_script ?? null,
  ];
}

const FLEET: Seen = {
  id: 'fleet',
  views: 1,
  clicks: 0,
  last: '2026-12-18T10:00:08.000000+05:30',
  zone: 'America/New_York',
  geoZone: 'Europe/London',
  version: 146,
};

const SEEN = [
  seenRow({ id: 'owner', ip: HOME, last: '2026-12-18T12:00:00.000000+05:30' }),
  seenRow({ id: 'family', ip: HOME, shared: [HOME] }),
  seenRow({ id: 'phone', ip: PHONE, shared: [PHONE] }),
  seenRow({ id: 'relay', ip: RELAY, shared: [RELAY] }),
  seenRow({ id: 'odd', ip: ODD, shared: [ODD] }),
  seenRow(FLEET),
  seenRow({ ...FLEET, id: 'known-bot' }),
  seenRow({ id: 'reader', days: 4, paths: ['/', '/blog/a'] }),
];

const PROFILES = [
  profileRow('owner', 'true'),
  profileRow('known-bot', null, { visitor_kind: 'automated' }),
  profileRow('reader', null, { visitor_mine: 'probably you' }),
];

const READING = [
  ['reader', '/blog/a', 95, 0.95],
  ['reader', '/', 10, 1],
];

const ARRIVALS = [
  ['reader', 'Organic Search', 'www.example.com', 300],
  ['family', 'Direct', '$direct', 20],
];

type Answers = Map<string, unknown[][] | number>;

/** PostHog's answer to one query request from `answers`; a number is that status. */
function mockAnswer(answers: Answers, init: RequestInit): Response {
  const { query } = JSON.parse(String(init.body));
  const answer = answers.get(query.query);
  if (answer === undefined)
    throw new Error(`unexpected query: ${query.query.slice(0, 80)}`);
  if (typeof answer === 'number') return new Response('no', { status: answer });
  return Response.json({ results: answer });
}

type Calls = { sql: string[]; values: unknown[]; proxy: string[]; batches: unknown[] };

function mockServices(t: TestContext, answers: Answers, capture = 200): Calls {
  const calls: Calls = { sql: [], values: [], proxy: [], batches: [] };
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === 'proxycheck.io') {
      const ips = (new URLSearchParams(String(init.body)).get('ips') ?? '').split(',');
      calls.proxy.push(...ips);
      return Response.json({
        status: 'ok',
        ...Object.fromEntries(ips.map((ip) => [ip, NETS[ip]])),
      });
    }
    if (url.hostname === 'us.i.posthog.com') {
      calls.batches.push(JSON.parse(String(init.body)));
      return new Response(null, { status: capture });
    }
    const { query } = JSON.parse(String(init.body));
    calls.sql.push(query.query);
    calls.values.push(query.values);
    return mockAnswer(answers, init);
  });
  return calls;
}

/** The newest believable Chrome among clicks, per month (see `CHROME_SQL`). */
const CHROME = [['2026-12-01', 159]];

const censusAnswers = (): Answers =>
  new Map<string, unknown[][] | number>([
    [seenSql('30d'), SEEN],
    [profilesSql(), PROFILES],
    [readingSql('30d'), READING],
    [arrivalsSql(), ARRIVALS],
    [CHROME_SQL, CHROME],
    [linksSql('30d'), []],
  ]);

const ownerKey = (ip: string) => `visitors:owner-ip:${ip}`;

let redis: VisitorRedis;
beforeEach(() => {
  // The server saw the owner sign in from the home line.
  redis = new VisitorRedis();
  redis.store.set(ownerKey(HOME), 1);
  setRedis(redis);
});
afterEach(() => {
  setRedis(null);
  delete process.env.NEXT_PUBLIC_POSTHOG_KEY;
});

test('takeCensus: the six queries, the owner, probably the owner, and the automated', async (t) => {
  const calls = mockServices(t, censusAnswers());
  const census = await takeCensus(ENV, '30d', PAGES);
  assert.deepEqual(
    new Set(calls.sql),
    new Set([
      seenSql('30d'),
      profilesSql(),
      readingSql('30d'),
      arrivalsSql(),
      CHROME_SQL,
      linksSql('30d'),
    ])
  );
  assert.equal(census.now, NOW);

  const by = new Map(census.visitors.map((v) => [v.id, v]));
  assert.equal(by.get('owner')?.mine, 'you');
  assert.equal(
    by.get('family')?.mine,
    'probably you',
    'shares a home line with the owner'
  );
  assert.equal(by.get('phone')?.mine, null, 'mobile data is shared by strangers');
  assert.equal(by.get('relay')?.mine, null, 'a relay is shared by strangers');
  assert.equal(by.get('odd')?.mine, null, 'an unknown network does not count');
  assert.equal(by.get('reader')?.mine, null);

  assert.deepEqual(by.get('fleet')?.verdict, {
    kind: 'automated',
    why: 'clock does not match address',
  });
  assert.deepEqual(by.get('known-bot')?.verdict.kind, 'automated');
  assert.deepEqual(by.get('relay')?.network, {
    name: 'icloud private relay',
    kind: 'vpn',
    asn: 'AS64502',
    org: null,
  });

  assert.deepEqual(
    census.pending.automated,
    ['fleet'],
    'the stored bot is already left out'
  );
  assert.deepEqual(census.pending.mine.sort(), ['family', 'owner']);

  const reader = by.get('reader')!;
  assert.equal(reader.loyalty, 'regular');
  assert.equal(reader.reads, 'blog');
  assert.equal(reader.depth, 'end');
  assert.equal(reader.source, 'search');
  assert.equal(reader.sourceSite, 'example.com');
  assert.equal(reader.seconds, 300);
  assert.equal(reader.facts.model, 'Pixel 9');
  assert.equal(reader.facts.memoryGb, '8');
  assert.equal(by.get('phone')?.source, 'other');
  assert.equal(by.get('phone')?.sourceSite, 'direct');
});

test('takeCensus: probably the owner only through a line the server saw the owner on', async (t) => {
  // A stranger marks their own browser (the cookie, or a forged flag) on
  // their home line: the people sharing that line stay visitors.
  const answers = censusAnswers();
  answers.set(seenSql('30d'), [
    seenRow({ id: 'stranger', ip: FAR }),
    seenRow({ id: 'neighbour', ip: FAR, shared: [FAR] }),
    seenRow({ id: 'family', ip: HOME, shared: [HOME] }),
  ]);
  answers.set(profilesSql(), [profileRow('stranger', 'true')]);
  mockServices(t, answers);
  let by = new Map((await takeCensus(ENV, '30d', PAGES)).visitors.map((v) => [v.id, v]));
  assert.equal(by.get('stranger')?.mine, 'you', 'a marked browser hides only itself');
  assert.equal(by.get('neighbour')?.mine, null);
  assert.equal(by.get('family')?.mine, 'probably you', 'a recorded line still counts');

  // Once the server has seen the owner on that line, it counts too.
  redis.store.set(ownerKey(FAR), 1);
  by = new Map((await takeCensus(ENV, '30d', PAGES)).visitors.map((v) => [v.id, v]));
  assert.equal(by.get('neighbour')?.mine, 'probably you');
});

test('takeCensus: a stored “probably you” sticks only through a recorded address', async (t) => {
  const answers = censusAnswers();
  answers.set(seenSql('30d'), [
    seenRow({ id: 'kept', ip: null, shared: [HOME] }),
    seenRow({ id: 'dropped', ip: null, shared: [FAR] }),
  ]);
  answers.set(profilesSql(), [
    profileRow('kept', null, { visitor_mine: 'probably you' }),
    profileRow('dropped', null, { visitor_mine: 'probably you' }),
  ]);
  t.mock.method(console, 'error', () => {});
  // proxycheck is out: no address has a fresh network this load.
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) =>
    new URL(String(input)).hostname === 'proxycheck.io'
      ? new Response('busy', { status: 503 })
      : mockAnswer(answers, init)
  );
  const by = new Map(
    (await takeCensus(ENV, '30d', PAGES)).visitors.map((v) => [v.id, v])
  );
  assert.equal(by.get('kept')?.mine, 'probably you');
  assert.equal(by.get('dropped')?.mine, null);
});

test('takeCensus: waits 20 seconds for PostHog, past a card’s 10', async (t) => {
  // A cold census scan took 7 to 10 s on the live project: at 10 s the census
  // timed out and every census card said PostHog did not answer.
  const answers = censusAnswers();
  const waits = new WeakMap<AbortSignal, number>();
  const asked: (number | undefined)[] = [];
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    const signal = realTimeout(ms);
    waits.set(signal, ms);
    return signal;
  });
  t.mock.method(console, 'error', () => {});
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    if (new URL(String(input)).hostname === 'proxycheck.io') {
      return new Response('busy', { status: 503 });
    }
    asked.push(init.signal ? waits.get(init.signal) : undefined);
    return mockAnswer(answers, init);
  });
  await takeCensus(ENV, '30d', PAGES);
  assert.ok(asked.length >= 6);
  assert.deepEqual(new Set(asked), new Set([20_000]));
});

test('takeCensus: with Redis down nobody is probably the owner this load', async (t) => {
  t.mock.method(console, 'error', () => {});
  redis.broken = true;
  const answers = censusAnswers();
  answers.set(profilesSql(), [
    ...PROFILES,
    profileRow('family', null, { visitor_mine: 'probably you' }),
  ]);
  mockServices(t, answers);
  const by = new Map(
    (await takeCensus(ENV, '30d', PAGES)).visitors.map((v) => [v.id, v])
  );
  assert.equal(by.get('owner')?.mine, 'you');
  assert.equal(by.get('family')?.mine, null);
});

test('takeCensus: the outdated-browser rule gives the same verdict on every range', async (t) => {
  // A quick Chrome 146 view whose clock matches its address: only rule 3 can
  // catch it. The 30 days hold a clicking Chrome 159 visitor; today does not.
  const bot = seenRow({ ...FLEET, zone: 'Europe/London' });
  const clicker = seenRow({ id: 'clicker', last: '2026-11-20T10:00:00.000000+05:30' });
  const answers = censusAnswers();
  answers.set(seenSql('30d'), [bot, clicker]);
  answers.set(seenSql('today'), [bot]);
  answers.set(readingSql('today'), []);
  answers.set(linksSql('today'), []);
  mockServices(t, answers);
  for (const range of ['today', '30d'] as const) {
    const census = await takeCensus(ENV, range, PAGES);
    const fleet = census.visitors.find((v) => v.id === 'fleet');
    assert.deepEqual(
      fleet?.verdict,
      { kind: 'automated', why: 'outdated browser' },
      range
    );
  }
});

test('takeCensus: never more than four PostHog queries at once', async (t) => {
  const answers = censusAnswers();
  let open = 0;
  let most = 0;
  const asked: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    if (new URL(String(input)).hostname === 'proxycheck.io') {
      return Response.json({ status: 'ok' });
    }
    asked.push(JSON.parse(String(init.body)).query.query);
    open += 1;
    most = Math.max(most, open);
    // Stay open for a few turns of the event loop's microtasks, so queries
    // started together overlap; no wall-clock wait.
    for (let i = 0; i < 20; i++) await Promise.resolve();
    open -= 1;
    return mockAnswer(answers, init);
  });
  await takeCensus(ENV, '30d', PAGES);
  assert.ok(asked.includes(CHROME_SQL));
  assert.ok(asked.includes(linksSql('30d')));
  assert.equal(most, 4);
});

test('takeCensus: one lookup for latest and shared addresses; a visitor without a fresh lookup keeps its stored network', async (t) => {
  const answers = censusAnswers();
  answers.set(seenSql('30d'), [seenRow({ id: 'stored', ip: '10.0.0.1' })]);
  answers.set(profilesSql(), [
    profileRow('stored', null, {
      net_name: 'example net',
      net_kind: 'line',
      net_asn: 'AS64509',
      net_org: '',
    }),
  ]);
  const calls = mockServices(t, answers);
  const census = await takeCensus(ENV, '30d', PAGES);
  assert.deepEqual(calls.proxy, []);
  assert.deepEqual(census.visitors[0].network, {
    name: 'example net',
    kind: 'line',
    asn: 'AS64509',
    org: null,
  });
});

test('takeCensus: a failed seen or reading query rejects', async (t) => {
  for (const failing of [seenSql('30d'), readingSql('30d')]) {
    const answers = censusAnswers();
    answers.set(failing, 500);
    mockServices(t, answers);
    await assert.rejects(takeCensus(ENV, '30d', PAGES));
    t.mock.restoreAll();
  }
});

test('audienceOf: pending ids by whether mine is included', () => {
  const census = {
    now: NOW,
    visitors: [],
    serverSince: null,
    pending: { automated: ['b1'], mine: ['m1'] },
  };
  assert.deepEqual(audienceOf(census, false), { mine: false, pending: ['b1', 'm1'] });
  assert.deepEqual(audienceOf(census, true), { mine: true, pending: ['b1'] });
  assert.deepEqual(audienceOf(null, false), { mine: false, pending: [] });
});

type Batch = {
  api_key: string;
  batch: { properties: { distinct_id: string; $set: Record<string, string> } }[];
};

test('saveLabels: sends only changed keys, newest first, nothing for a visitor already right', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = 'phc_test_token';
  const answers = censusAnswers();
  const right = {
    visitor_kind: 'person',
    visitor_why: '',
    visitor_loyalty: 'first-time',
    visitor_reads: 'home',
    visitor_depth: 'glance',
    visitor_source: 'other',
    net_name: 'example line',
    net_kind: 'line',
    net_asn: 'AS64503',
    visitor_script: 'ran',
  };
  answers.set(seenSql('30d'), [
    seenRow({ id: 'newer', last: '2026-12-18T11:00:00.000000+05:30' }),
    seenRow({ id: 'same' }),
    seenRow({ id: 'older', last: '2026-12-18T10:00:00.000000+05:30' }),
  ]);
  answers.set(profilesSql(), [
    profileRow('same', null, { ...right, visitor_mine: '' }),
    profileRow('older', null, { ...right, visitor_mine: '', visitor_depth: 'part' }),
  ]);
  answers.set(readingSql('30d'), []);
  answers.set(arrivalsSql(), []);
  const calls = mockServices(t, answers);
  const census = await takeCensus(ENV, '30d', PAGES);
  assert.equal(await saveLabels(census), true);

  assert.equal(calls.batches.length, 1);
  const { api_key, batch } = calls.batches[0] as Batch;
  assert.equal(api_key, 'phc_test_token');
  assert.deepEqual(
    batch.map((b) => b.properties.distinct_id),
    ['newer', 'older']
  );
  assert.deepEqual(batch[0].properties.$set, { ...right, visitor_mine: '' });
  assert.deepEqual(batch[1].properties.$set, { visitor_depth: 'glance' });
});

test('saveLabels: at most 500 visitors a load', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = 'phc_test_token';
  const answers = censusAnswers();
  answers.set(
    seenSql('30d'),
    Array.from({ length: 501 }, (_, i) => seenRow({ id: `v${i}`, ip: null }))
  );
  answers.set(profilesSql(), []);
  const calls = mockServices(t, answers);
  assert.equal(await saveLabels(await takeCensus(ENV, '30d', PAGES)), true);
  assert.equal((calls.batches[0] as Batch).batch.length, 500);
});

test('saveLabels: a 500 returns false without throwing; nothing to change asks nothing', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = 'phc_test_token';
  t.mock.method(console, 'error', () => {});
  const calls = mockServices(t, censusAnswers(), 500);
  const census = await takeCensus(ENV, '30d', PAGES);
  assert.equal(await saveLabels(census), false);
  assert.equal(calls.batches.length, 1);
  assert.equal(await saveLabels({ ...census, visitors: [] }), true);
  assert.equal(calls.batches.length, 1);
});

const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.4 Mobile/15E148 Safari/604.1';

test('takeCensus: a reader whose blocker stopped the script is counted from the server’s page views', async (t) => {
  const answers = censusAnswers();
  answers.set(seenSql('30d'), [
    seenRow({
      id: 'blocked',
      views: 0,
      clicks: 0,
      browserEvents: 0,
      serverViews: 2,
      serverPaths: ['/', '/quotes'],
      paths: [],
      os: null,
      deviceType: null,
      browser: null,
      ua: IPHONE_UA,
      navigated: 'true',
    }),
    // Opened in a background tab: posthog-js holds `$pageview` until the tab is
    // seen, but the script ran and sent its facts (`$set`, `visitor_network`),
    // which the activity columns never see, so it is not blocked.
    seenRow({
      id: 'hidden-tab',
      views: 0,
      clicks: 0,
      browserEvents: 0,
      scriptElse: 1,
      serverViews: 2,
      serverPaths: ['/quotes'],
      paths: [],
      os: null,
      deviceType: null,
      browser: null,
      ua: IPHONE_UA,
      navigated: 'true',
    }),
    seenRow({ id: 'script', serverViews: 3, views: 3, serverPaths: ['/'] }),
    seenRow({
      id: 'one-hit',
      views: 0,
      clicks: 0,
      browserEvents: 0,
      serverViews: 1,
      serverPaths: ['/'],
      paths: [],
      ua: IPHONE_UA,
      navigated: 'false',
    }),
  ]);
  answers.set(profilesSql(), []);
  mockServices(t, answers);
  const census = await takeCensus(ENV, '30d', PAGES);
  const by = new Map(census.visitors.map((v) => [v.id, v]));

  const blocked = by.get('blocked')!;
  assert.equal(blocked.script, 'blocked');
  assert.equal(blocked.views, 2);
  assert.deepEqual(blocked.paths, ['/', '/quotes']);
  // PostHog parses no device out of a server event: the user agent names it.
  assert.equal(blocked.deviceType, 'Mobile');
  assert.equal(blocked.os, 'iOS');
  assert.equal(blocked.browser, 'Mobile Safari');
  assert.equal(blocked.userAgent, IPHONE_UA);
  assert.deepEqual(blocked.verdict, { kind: 'person', why: '' });

  // The script reported no page view: the server's views, paths and device stand.
  const hidden = by.get('hidden-tab')!;
  assert.equal(hidden.script, 'ran');
  assert.equal(hidden.views, 2);
  assert.deepEqual(hidden.paths, ['/quotes']);
  assert.equal(hidden.deviceType, 'Mobile');
  assert.equal(hidden.os, 'iOS');
  assert.deepEqual(hidden.verdict, { kind: 'person', why: '' });

  const script = by.get('script')!;
  assert.equal(script.script, 'ran');
  assert.equal(script.views, 3);
  assert.equal(script.os, 'Windows');

  assert.deepEqual(by.get('one-hit')?.verdict, {
    kind: 'automated',
    why: 'no script, one request',
  });
  assert.deepEqual(census.pending.automated, ['one-hit']);
});

/** A reader without the script who asked for `serverPaths`, two page views. */
const scriptless = (id: string, serverPaths: string[], ua = IPHONE_UA) =>
  seenRow({
    id,
    views: 0,
    clicks: 0,
    browserEvents: 0,
    serverViews: 2,
    serverPaths,
    paths: [],
    ua,
    navigated: 'true',
  });

test('takeCensus: without the script, only probes for pages the site does not have are automated', async (t) => {
  const answers = censusAnswers();
  answers.set(seenSql('30d'), [
    scriptless('probe', ['/wp-admin', '/login']),
    scriptless('reader', ['/quotes']),
    // A probe first, then a real page: a reader who mistyped.
    scriptless('lost', ['/wp-admin', '/blog']),
  ]);
  answers.set(profilesSql(), []);
  mockServices(t, answers);
  const by = new Map(
    (await takeCensus(ENV, '30d', PAGES)).visitors.map((v) => [v.id, v.verdict])
  );
  assert.deepEqual(by.get('probe'), {
    kind: 'automated',
    why: 'no script, unknown pages',
  });
  assert.deepEqual(by.get('reader'), { kind: 'person', why: '' });
  assert.deepEqual(by.get('lost'), { kind: 'person', why: '' });

  // The site's pages could not be read: nobody is judged by them.
  mockServices(t, answers);
  const unread = await takeCensus(ENV, '30d', null);
  assert.ok(unread.visitors.every((v) => v.verdict.kind === 'person'));
});

test('takeCensus: a scanner’s user agent on its server page views is automated', async (t) => {
  const answers = censusAnswers();
  answers.set(seenSql('30d'), [
    scriptless(
      'observatory',
      ['/'],
      'Mozilla/5.0 (X11; Linux x86_64; rv:129.0) Gecko/20100101 Firefox/129.0 Observatory/129.0'
    ),
  ]);
  answers.set(profilesSql(), []);
  mockServices(t, answers);
  const census = await takeCensus(ENV, '30d', PAGES);
  assert.deepEqual(census.visitors[0].verdict, {
    kind: 'automated',
    why: 'scanner or crawler',
  });
});

test('takeCensus: server counting began at the earliest server page view; a range that starts before it is clipped', async (t) => {
  const answers = censusAnswers();
  answers.set(seenSql('30d'), [
    seenRow({
      id: 'late',
      serverViews: 1,
      serverFirst: '2026-12-19T01:40:00.000000+05:30',
    }),
    // Times from PostHog carry an offset: this one is the earliest instant.
    seenRow({
      id: 'first',
      serverViews: 3,
      serverFirst: '2026-12-18T19:21:00.000000+00:00',
    }),
    // No server page view: its column is the epoch, never the start.
    seenRow({ id: 'script-only' }),
  ]);
  answers.set(seenSql('today'), answers.get(seenSql('30d'))!);
  answers.set(readingSql('today'), []);
  answers.set(linksSql('today'), []);
  mockServices(t, answers);
  const month = await takeCensus(ENV, '30d', PAGES);
  assert.deepEqual(month.serverSince, {
    at: '2026-12-18T19:21:00.000000+00:00',
    clips: true,
  });
  // Today began at midnight in the project's zone, 18 Dec 18:30 UTC: before it.
  assert.deepEqual((await takeCensus(ENV, 'today', PAGES)).serverSince?.clips, true);

  // Counting began before today: nothing to clip.
  answers.set(seenSql('today'), [
    seenRow({
      id: 'first',
      serverViews: 3,
      serverFirst: '2026-12-18T23:59:00.000000+05:30',
    }),
  ]);
  assert.deepEqual((await takeCensus(ENV, 'today', PAGES)).serverSince, {
    at: '2026-12-18T23:59:00.000000+05:30',
    clips: false,
  });

  // The server saw none of them.
  answers.set(seenSql('30d'), [seenRow({ id: 'script-only' })]);
  assert.equal((await takeCensus(ENV, '30d', PAGES)).serverSince, null);
});

const RESTORED = '2026-12-18T11:00:00.000000+05:30';

/** `fresh` was issued when the cookie was lost: one server page view, then `kept` came back. */
const restoredSeen = (kept: Omit<Seen, 'id'> = {}): unknown[][] => [
  seenRow({
    id: 'kept',
    first: '2026-12-01T09:00:00.000000+05:30',
    last: RESTORED,
    views: 3,
    clicks: 2,
    serverViews: 2,
    browserEvents: 6,
    paths: ['/', '/blog/a'],
    days: 2,
    dayList: ['2026-12-01', '2026-12-18'],
    ...kept,
  }),
  seenRow({ id: 'stranger', ip: PHONE, last: '2026-12-18T10:30:00.000000+05:30' }),
  seenRow({
    id: 'fresh',
    first: '2026-12-18T10:59:59.000000+05:30',
    last: '2026-12-18T10:59:59.000000+05:30',
    views: 0,
    clicks: 0,
    browserEvents: 0,
    serverViews: 1,
    serverPaths: ['/quotes'],
    paths: [],
    ua: IPHONE_UA,
    navigated: 'false',
    dayList: ['2026-12-18'],
  }),
];

test('takeCensus: an id a restore replaced is folded into the restored id, counted once', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = 'phc_test_token';
  const answers = censusAnswers();
  answers.set(seenSql('30d'), restoredSeen());
  answers.set(profilesSql(), []);
  answers.set(readingSql('30d'), [
    ['kept', '/blog/a', 40, 0.5],
    ['fresh', '/blog/a', 60, 0.95],
  ]);
  answers.set(arrivalsSql(), [
    ['kept', 'Organic Search', 'www.example.com', 300],
    ['fresh', 'Direct', '$direct', 20],
  ]);
  answers.set(linksSql('30d'), [['kept', FAR, null, 'fresh']]);
  const calls = mockServices(t, answers);
  const census = await takeCensus(ENV, '30d', PAGES);

  assert.deepEqual(
    census.visitors.map((v) => v.id),
    ['kept', 'stranger']
  );
  const kept = census.visitors[0];
  assert.equal(kept.script, 'ran');
  assert.equal(kept.serverViews, 3);
  assert.equal(kept.browserEvents, 6);
  // Its server page view is the same load the script counted under `kept`.
  assert.equal(kept.views, 3);
  assert.equal(kept.clicks, 2);
  assert.deepEqual(kept.paths, ['/', '/blog/a', '/quotes']);
  assert.equal(kept.firstSeen, '2026-12-01T09:00:00.000000+05:30');
  assert.equal(kept.lastSeen, RESTORED);
  assert.deepEqual(kept.dayList, ['2026-12-01', '2026-12-18']);
  assert.equal(kept.days, 2);
  assert.equal(kept.os, 'Windows');
  assert.deepEqual(kept.reading, [{ path: '/blog/a', seconds: 100, depth: 0.95 }]);
  assert.equal(kept.depth, 'end');
  assert.equal(kept.source, 'search');
  assert.equal(kept.seconds, 320);
  assert.deepEqual(kept.sameAs, []);
  assert.deepEqual(kept.verdict, { kind: 'person', why: '' });
  // Alone, `fresh` (one server request, no click) would have been automated.
  assert.deepEqual(census.pending, { automated: [], mine: [] });

  const stranger = census.visitors[1];
  assert.equal(stranger.serverViews, 0);
  assert.equal(stranger.views, 2);
  assert.deepEqual(stranger.paths, ['/']);
  assert.equal(stranger.firstSeen, '2026-12-18T10:00:00.000000+05:30');

  assert.equal(await saveLabels(census), true);
  assert.deepEqual(
    (calls.batches[0] as Batch).batch.map((b) => b.properties.distinct_id),
    ['kept', 'stranger']
  );
});

test('takeCensus: a folded id is left out of the cards wherever its restored id is', async (t) => {
  const owned = censusAnswers();
  owned.set(seenSql('30d'), restoredSeen());
  owned.set(profilesSql(), [profileRow('kept', 'true', { visitor_mine: 'you' })]);
  owned.set(linksSql('30d'), [['kept', FAR, null, 'fresh']]);
  mockServices(t, owned);
  const mine = await takeCensus(ENV, '30d', PAGES);
  // The stored label already says `you`, but `fresh` carries no label at all.
  assert.deepEqual(mine.pending, { automated: [], mine: ['fresh'] });
  assert.deepEqual(audienceOf(mine, false).pending, ['fresh']);
  assert.deepEqual(audienceOf(mine, true).pending, []);
  t.mock.restoreAll();

  const fleet = censusAnswers();
  fleet.set(seenSql('30d'), restoredSeen({ clicks: 0, traffic: 'Bot' }));
  fleet.set(profilesSql(), [profileRow('kept', null, { visitor_kind: 'automated' })]);
  fleet.set(linksSql('30d'), [['kept', FAR, null, 'fresh']]);
  mockServices(t, fleet);
  const bots = await takeCensus(ENV, '30d', PAGES);
  assert.equal(bots.visitors[0].verdict.kind, 'automated');
  assert.deepEqual(bots.pending, { automated: ['fresh'], mine: [] });
  assert.deepEqual(audienceOf(bots, true).pending, ['fresh']);
});

test('takeCensus: a chain of restores folds into the one id never replaced', async (t) => {
  const answers = censusAnswers();
  answers.set(seenSql('30d'), [
    seenRow({
      id: 'a',
      last: '2026-12-18T12:00:00.000000+05:30',
      dayList: ['2026-12-18'],
    }),
    seenRow({
      id: 'b',
      last: '2026-12-10T12:00:00.000000+05:30',
      views: 4,
      paths: ['/b'],
      dayList: ['2026-12-10'],
    }),
    seenRow({
      id: 'c',
      first: '2026-12-01T08:00:00.000000+05:30',
      last: '2026-12-01T12:00:00.000000+05:30',
      views: 0,
      clicks: 0,
      browserEvents: 0,
      serverViews: 1,
      serverPaths: ['/c'],
      paths: [],
      dayList: ['2026-12-01'],
    }),
    seenRow({ id: 'other', ip: PHONE }),
  ]);
  answers.set(profilesSql(), []);
  answers.set(linksSql('30d'), [
    ['a', FAR, null, 'b'],
    ['b', FAR, null, 'c'],
  ]);
  mockServices(t, answers);
  const census = await takeCensus(ENV, '30d', PAGES);
  assert.deepEqual(
    census.visitors.map((v) => v.id),
    ['a', 'other']
  );
  const a = census.visitors[0];
  assert.equal(a.views, 6);
  assert.equal(a.serverViews, 1);
  assert.deepEqual(a.paths, ['/', '/b', '/c']);
  assert.equal(a.firstSeen, '2026-12-01T08:00:00.000000+05:30');
  assert.equal(a.days, 3);
  assert.equal(a.loyalty, 'regular');
  assert.equal(census.visitors[1].views, 2);
  assert.equal(census.visitors[1].loyalty, 'first-time');
});

test('takeCensus: a shared fingerprint with a shared address is one person, and a restore folds', async (t) => {
  const answers = censusAnswers();
  answers.set(seenSql('30d'), [
    seenRow({ id: 'kept', ip: FAR, dayList: ['2026-12-01'] }),
    seenRow({ id: 'fresh', ip: FAR, dayList: ['2026-12-05'] }),
    seenRow({ id: 'twin', ip: PHONE, dayList: ['2026-12-09'] }),
    seenRow({ id: 'stranger', ip: PHONE, dayList: ['2026-12-09'] }),
  ]);
  answers.set(profilesSql(), [
    profileRow('kept', null, {}, { fpId: 'fp-a' }),
    profileRow('twin', null, {}, { fpId: 'fp-a' }),
    profileRow('stranger', null, {}, { fpId: 'fp-b' }),
  ]);
  answers.set(linksSql('30d'), [
    // `kept` came back after its cookie was lost and replaced `fresh`.
    ['kept', FAR, null, 'fresh'],
    ['kept', FAR, '1.0.0.40', null],
    // The same fingerprint seen at an address `kept` used.
    ['twin', PHONE, '1.0.0.40', null],
  ]);
  mockServices(t, answers);
  const by = new Map(
    (await takeCensus(ENV, '30d', PAGES)).visitors.map((v) => [v.id, v])
  );
  assert.equal(by.has('fresh'), false);
  assert.deepEqual(by.get('kept')?.sameAs, [{ id: 'twin', why: 'fingerprint+address' }]);
  assert.deepEqual(by.get('twin')?.sameAs, [{ id: 'kept', why: 'fingerprint+address' }]);
  assert.deepEqual(by.get('stranger')?.sameAs, []);
  // Three days across the set: a regular, though no one id came three times.
  assert.equal(by.get('kept')?.days, 2);
  assert.equal(by.get('twin')?.days, 1);
  for (const id of ['kept', 'twin']) assert.equal(by.get(id)?.loyalty, 'regular', id);
  assert.equal(by.get('stranger')?.loyalty, 'first-time');
});

test('takeCensus: behind a VPN, the address WebRTC saw names the place and the network', async (t) => {
  const answers = censusAnswers();
  answers.set(seenSql('30d'), [
    seenRow({ id: 'tunnel', ip: RELAY }),
    // Its WebRTC address differs too, but it is on a plain line: nothing hidden.
    seenRow({ id: 'dual', ip: FAR }),
  ]);
  answers.set(profilesSql(), [
    profileRow('tunnel', null, {}, { webrtc: `${RELAY}, ${HOME}, 10.0.0.2` }),
    profileRow('dual', null, {}, { webrtc: HOME }),
  ]);
  process.env.NEXT_PUBLIC_POSTHOG_KEY = 'phc_test_token';
  const calls = mockServices(t, answers);
  const census = await takeCensus(ENV, '30d', PAGES);
  const by = new Map(census.visitors.map((v) => [v.id, v]));
  const tunnel = by.get('tunnel')!;
  assert.deepEqual(tunnel.realIps, [HOME]);
  assert.equal(tunnel.realIp, HOME);
  assert.equal(tunnel.network?.name, 'example broadband');
  assert.equal(tunnel.network?.kind, 'line');
  assert.equal(tunnel.via?.name, 'icloud private relay');
  assert.ok(calls.proxy.includes(HOME));

  const dual = by.get('dual')!;
  assert.deepEqual(dual.realIps, [HOME]);
  assert.equal(dual.realIp, null);
  assert.equal(dual.via, null);
  assert.equal(dual.network?.name, 'example line');

  assert.equal(await saveLabels(census), true);
  const sent = (calls.batches[0] as Batch).batch.find(
    (b) => b.properties.distinct_id === 'tunnel'
  );
  assert.equal(sent?.properties.$set.net_name, 'example broadband');
  assert.equal(sent?.properties.$set.visitor_script, 'ran');
});

test('takeCensus: a forged list of 700 WebRTC addresses costs at most four lookups per visitor', async (t) => {
  const forged = Array.from(
    { length: 700 },
    (_, i) => `1.2.${Math.floor(i / 250)}.${(i % 250) + 1}`
  ).join(', ');
  const answers = censusAnswers();
  answers.set(seenSql('30d'), [
    seenRow({ id: 'tunnel', ip: RELAY }),
    seenRow({ id: 'other', ip: RELAY }),
  ]);
  answers.set(profilesSql(), [
    profileRow('tunnel', null, {}, { webrtc: forged }),
    profileRow('other', null, {}, { webrtc: forged.split(', ').reverse().join(', ') }),
  ]);
  answers.set(linksSql('30d'), [['tunnel', RELAY, forged, null]]);
  const calls = mockServices(t, answers);
  const census = await takeCensus(ENV, '30d', PAGES);
  for (const v of census.visitors) assert.equal(v.realIps.length, 4, v.id);
  const asked = calls.proxy.filter((ip) => ip !== RELAY);
  assert.equal(asked.length, 8);
  assert.equal(new Set(asked).size, 8);
});

test('takeCensus: a Mac’s version comes from its platform version when the browser gives it', async (t) => {
  const answers = censusAnswers();
  answers.set(seenSql('30d'), [
    seenRow({ id: 'mac', os: 'Mac OS X', osVersion: '10.15.7' }),
    seenRow({ id: 'old-mac', os: 'Mac OS X', osVersion: '10.15.7' }),
  ]);
  answers.set(profilesSql(), [
    profileRow('mac', null, {}, { platformVersion: '26.4.1' }),
  ]);
  mockServices(t, answers);
  const by = new Map(
    (await takeCensus(ENV, '30d', PAGES)).visitors.map((v) => [v.id, v])
  );
  assert.equal(by.get('mac')?.osVersion, '26.4.1');
  assert.equal(by.get('old-mac')?.osVersion, '10.15.7');
});

const sentKeys = () => redis.sets.filter((s) => s.key.startsWith('visitors:sent:'));

test('saveLabels: a second load inside PostHog’s delay does not send the same labels again', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = 'phc_test_token';
  const calls = mockServices(t, censusAnswers());
  // The stored labels stay stale between the two loads, as they do for the
  // few minutes PostHog takes to apply a $set.
  const census = await takeCensus(ENV, '30d', PAGES);
  assert.equal(await saveLabels(census), true);
  assert.equal(await saveLabels(census), true);
  assert.equal(calls.batches.length, 1);
  const sent = (calls.batches[0] as Batch).batch.length;
  assert.equal(sentKeys().length, sent);
  assert.ok(sentKeys().every((s) => s.ex === 7 * 86_400));
});

test('saveLabels: a label that changed since the last send is sent again', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = 'phc_test_token';
  const calls = mockServices(t, censusAnswers());
  const census = await takeCensus(ENV, '30d', PAGES);
  assert.equal(await saveLabels(census), true);
  const changed = {
    ...census,
    visitors: census.visitors.map((v) =>
      v.id === 'reader' ? { ...v, depth: 'part' as const } : v
    ),
  };
  assert.equal(await saveLabels(changed), true);
  assert.equal(calls.batches.length, 2);
  const { batch } = calls.batches[1] as Batch;
  assert.deepEqual(
    batch.map((b) => b.properties.distinct_id),
    ['reader']
  );
  assert.equal(batch[0].properties.$set.visitor_depth, 'part');
});

test('saveLabels: a failed send leaves no memo, so the next load retries', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = 'phc_test_token';
  t.mock.method(console, 'error', () => {});
  const calls = mockServices(t, censusAnswers(), 500);
  const census = await takeCensus(ENV, '30d', PAGES);
  assert.equal(await saveLabels(census), false);
  assert.equal(sentKeys().length, 0);
  assert.equal(await saveLabels(census), false);
  assert.equal(calls.batches.length, 2);
});

test('saveLabels: with Redis down it sends as before and logs only the error name', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = 'phc_test_token';
  const errors: string[] = [];
  t.mock.method(console, 'error', (line: string) => errors.push(line));
  const calls = mockServices(t, censusAnswers());
  const census = await takeCensus(ENV, '30d', PAGES);
  redis.broken = true;
  assert.equal(await saveLabels(census), true);
  assert.equal(await saveLabels(census), true);
  assert.equal(calls.batches.length, 2);
  assert.ok(errors.includes('analytics: label memo not read (Error)'));
  assert.ok(
    errors.every((line) => !line.includes('reader') && !line.includes('redis down'))
  );
});

// --- one visitor -----------------------------------------------------------------

const ID = '01a1c077-example';

/** A recorded visit, newest event first as the query answers: [ts, event, session, path, prevPath, prevSeconds, prevDepth, url, copied]. */
const TIMELINE = [
  [
    '2026-12-18T11:00:00.000000+05:30',
    '$pageview',
    's2',
    '/daily/x',
    null,
    null,
    null,
    null,
    null,
  ],
  [
    '2026-12-18T10:03:00.000000+05:30',
    '$pageleave',
    's1',
    '/blog/a',
    '/blog/a',
    95,
    0.92,
    null,
    null,
  ],
  [
    '2026-12-18T10:02:00.000000+05:30',
    '$copy_autocapture',
    's1',
    '/blog/a',
    null,
    null,
    null,
    null,
    `  some\n  copied ${'x'.repeat(100)}`,
  ],
  [
    '2026-12-18T10:01:00.000000+05:30',
    '$pageview',
    's1',
    '/blog/a',
    '/',
    12.5,
    0.4,
    null,
    null,
  ],
  [
    '2026-12-18T10:00:30.000000+05:30',
    '$autocapture',
    's1',
    '/',
    null,
    null,
    null,
    'https://example.org/x?y=1',
    null,
  ],
  [
    '2026-12-18T10:00:20.000000+05:30',
    '$autocapture',
    's1',
    '/',
    null,
    null,
    null,
    'not a url',
    null,
  ],
  [
    '2026-12-18T10:00:01.000000+05:30',
    'visitor_network',
    's1',
    '/',
    null,
    null,
    null,
    null,
    null,
    '1.0.0.30',
  ],
  [
    '2026-12-18T10:00:00.000000+05:30',
    'server_pageview',
    null,
    '/',
    null,
    null,
    null,
    null,
    null,
    null,
  ],
  [
    '2026-12-18T10:00:00.000000+05:30',
    '$pageview',
    's1',
    '/',
    null,
    null,
    null,
    null,
    null,
  ],
];

function visitorAnswers(seen: unknown[][]): Answers {
  return new Map<string, unknown[][] | number>([
    [seenSql('one'), seen],
    [readingSql('one'), [[ID, '/blog/a', 95, 0.92]]],
    [profilesSql('one'), [profileRow(ID, null)]],
    [CHROME_SQL, CHROME],
    [TIMELINE_SQL, TIMELINE],
    [
      SESSIONS_SQL,
      [
        [
          's1',
          '2026-12-18T09:59:58.000000+05:30',
          185,
          'Organic Search',
          'www.example.com',
        ],
      ],
    ],
    [RECORDINGS_SQL, [['s1']]],
  ]);
}

test('fetchVisitor: the six visitor queries carry the id as a value, and visits are built from the events', async (t) => {
  const calls = mockServices(t, visitorAnswers([seenRow({ id: ID, ip: HOME })]));
  const got = await fetchVisitor(ENV, ID, PAGES);
  assert.ok(got);
  assert.equal(calls.sql.length, 7);
  calls.sql.forEach((sql, i) =>
    assert.equal(
      JSON.stringify(calls.values[i]),
      JSON.stringify(sql === CHROME_SQL ? {} : { id: ID }),
      sql
    )
  );
  assert.ok(calls.sql.every((sql) => !sql.includes(ID)));
  assert.equal(got.now, NOW);
  assert.equal(got.visitor.id, ID);
  assert.equal(got.visitor.network?.name, 'example broadband');
  assert.equal(got.visitor.source, 'search');
  assert.equal(got.visitor.seconds, 185);
  assert.deepEqual(
    got.visitor.verdict,
    { kind: 'person', why: '' },
    'clicks make a person'
  );

  assert.deepEqual(got.visits, [
    {
      sessionId: 's2',
      start: '2026-12-18T11:00:00.000000+05:30',
      seconds: 0,
      source: '',
      recording: false,
      webrtcIps: [],
      steps: [{ kind: 'page', path: '/daily/x', seconds: null, depth: null }],
    },
    {
      sessionId: 's1',
      start: '2026-12-18T09:59:58.000000+05:30',
      seconds: 185,
      source: 'search',
      recording: true,
      webrtcIps: ['1.0.0.30'],
      steps: [
        { kind: 'page', path: '/', seconds: 12.5, depth: 0.4 },
        { kind: 'out', host: 'example.org' },
        { kind: 'page', path: '/blog/a', seconds: 95, depth: 0.92 },
        { kind: 'copy', text: `some copied ${'x'.repeat(68)}` },
      ],
    },
  ]);
});

test('fetchVisitor: an outdated browser is judged against the clicks of its months, nothing stored', async (t) => {
  mockServices(t, visitorAnswers([seenRow({ ...FLEET, id: ID, zone: 'Europe/London' })]));
  const got = await fetchVisitor(ENV, ID, PAGES);
  assert.deepEqual(got?.visitor.verdict, { kind: 'automated', why: 'outdated browser' });
});

test('fetchVisitor: probably the owner only through a recorded line', async (t) => {
  const answers = visitorAnswers([seenRow({ id: ID, ip: FAR, shared: [FAR] })]);
  mockServices(t, answers);
  assert.equal((await fetchVisitor(ENV, ID, PAGES))?.visitor.mine, null);
  redis.store.set(ownerKey(FAR), 1);
  assert.equal((await fetchVisitor(ENV, ID, PAGES))?.visitor.mine, 'probably you');
});

test('fetchVisitor: an unknown id is null', async (t) => {
  mockServices(t, visitorAnswers([]));
  assert.equal(await fetchVisitor(ENV, 'nobody', PAGES), null);
});

test('fetchVisitor: a background tab never seen has its visits from the server’s page views', async (t) => {
  const answers = visitorAnswers([
    seenRow({
      id: ID,
      views: 0,
      clicks: 0,
      browserEvents: 0,
      scriptElse: 1,
      serverViews: 1,
      serverPaths: ['/quotes'],
      ua: IPHONE_UA,
    }),
  ]);
  answers.set(TIMELINE_SQL, [
    [
      '2026-12-18T10:00:02.000000+05:30',
      'visitor_network',
      's9',
      '/quotes',
      null,
      null,
      null,
      null,
      null,
      FAR,
    ],
    [
      '2026-12-18T10:00:00.000000+05:30',
      'server_pageview',
      null,
      '/quotes',
      null,
      null,
      null,
      null,
      null,
      null,
    ],
  ]);
  answers.set(SESSIONS_SQL, []);
  answers.set(RECORDINGS_SQL, []);
  mockServices(t, answers);
  const got = await fetchVisitor(ENV, ID, PAGES);
  assert.equal(got?.visitor.script, 'ran');
  assert.deepEqual(got?.visits, [
    {
      sessionId: 'server-2026-12-18T10:00:00.000000+05:30',
      start: '2026-12-18T10:00:00.000000+05:30',
      seconds: 0,
      source: '',
      recording: false,
      webrtcIps: [],
      steps: [{ kind: 'page', path: '/quotes', seconds: null, depth: null }],
    },
  ]);
});

test('fetchVisitor: a reader whose script was blocked has visits from the server’s page views', async (t) => {
  const answers = visitorAnswers([
    seenRow({
      id: ID,
      views: 0,
      clicks: 0,
      browserEvents: 0,
      serverViews: 3,
      serverPaths: ['/', '/quotes'],
      ua: IPHONE_UA,
    }),
  ]);
  const server = (ts: string, path: string) => [
    ts,
    'server_pageview',
    null,
    path,
    null,
    null,
    null,
    null,
    null,
    null,
  ];
  answers.set(TIMELINE_SQL, [
    server('2026-12-18T12:00:00.000000+05:30', '/'),
    server('2026-12-18T10:10:00.000000+05:30', '/quotes'),
    server('2026-12-18T10:00:00.000000+05:30', '/'),
  ]);
  answers.set(SESSIONS_SQL, []);
  answers.set(RECORDINGS_SQL, []);
  mockServices(t, answers);
  const got = await fetchVisitor(ENV, ID, PAGES);
  assert.equal(got?.visitor.script, 'blocked');
  // Page views 30 minutes or more apart are separate visits.
  assert.deepEqual(got?.visits, [
    {
      sessionId: 'server-2026-12-18T12:00:00.000000+05:30',
      start: '2026-12-18T12:00:00.000000+05:30',
      seconds: 0,
      source: '',
      recording: false,
      webrtcIps: [],
      steps: [{ kind: 'page', path: '/', seconds: null, depth: null }],
    },
    {
      sessionId: 'server-2026-12-18T10:00:00.000000+05:30',
      start: '2026-12-18T10:00:00.000000+05:30',
      seconds: 600,
      source: '',
      recording: false,
      webrtcIps: [],
      steps: [
        { kind: 'page', path: '/', seconds: null, depth: null },
        { kind: 'page', path: '/quotes', seconds: null, depth: null },
      ],
    },
  ]);
});
