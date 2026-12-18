// lib/visitors/census.ts against faked PostHog and proxycheck answers: who is
// the owner, who is probably the owner, who is automated and which of those
// the stored labels do not know yet; the labels it saves back; and one
// visitor's page with its visits built from a recorded event list. Fixtures use
// example.com and documentation addresses only.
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
  profilesSql,
  readingSql,
  seenSql,
} = await import('@/lib/visitors/query');

const ENV = { key: 'phx_test_key_123', projectId: '4242' };
const NOW = '2026-12-19T02:00:00.000000+05:30';

const HOME = '203.0.113.1';
const PHONE = '203.0.113.2';
const RELAY = '203.0.113.3';
const ODD = '203.0.113.4';
const FAR = '203.0.113.5';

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
};

/** One `seen` row, 31 columns, in the query's order. */
function seenRow(s: Seen): unknown[] {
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
    'Desktop',
    null,
    'Windows',
    '10',
    'Chrome',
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
    NOW,
  ];
}

/** One `profiles` row: owner flag, then the stored labels by name. */
function profileRow(
  id: string,
  owner: string | null,
  labels: Record<string, string> = {}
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
    '15.0',
    'arm 64',
    'Example GPU',
    8,
    8,
    'en-IN, hi',
    '4g',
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

test('takeCensus: the five queries, the owner, probably the owner, and the automated', async (t) => {
  const calls = mockServices(t, censusAnswers());
  const census = await takeCensus(ENV, '30d');
  assert.deepEqual(
    new Set(calls.sql),
    new Set([seenSql('30d'), profilesSql(), readingSql('30d'), arrivalsSql(), CHROME_SQL])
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
  let by = new Map((await takeCensus(ENV, '30d')).visitors.map((v) => [v.id, v]));
  assert.equal(by.get('stranger')?.mine, 'you', 'a marked browser hides only itself');
  assert.equal(by.get('neighbour')?.mine, null);
  assert.equal(by.get('family')?.mine, 'probably you', 'a recorded line still counts');

  // Once the server has seen the owner on that line, it counts too.
  redis.store.set(ownerKey(FAR), 1);
  by = new Map((await takeCensus(ENV, '30d')).visitors.map((v) => [v.id, v]));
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
  const by = new Map((await takeCensus(ENV, '30d')).visitors.map((v) => [v.id, v]));
  assert.equal(by.get('kept')?.mine, 'probably you');
  assert.equal(by.get('dropped')?.mine, null);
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
  const by = new Map((await takeCensus(ENV, '30d')).visitors.map((v) => [v.id, v]));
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
  mockServices(t, answers);
  for (const range of ['today', '30d'] as const) {
    const census = await takeCensus(ENV, range);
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
  await takeCensus(ENV, '30d');
  assert.ok(asked.includes(CHROME_SQL));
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
  const census = await takeCensus(ENV, '30d');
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
    await assert.rejects(takeCensus(ENV, '30d'));
    t.mock.restoreAll();
  }
});

test('audienceOf: pending ids by whether mine is included', () => {
  const census = { now: NOW, visitors: [], pending: { automated: ['b1'], mine: ['m1'] } };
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
  const census = await takeCensus(ENV, '30d');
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
  assert.equal(await saveLabels(await takeCensus(ENV, '30d')), true);
  assert.equal((calls.batches[0] as Batch).batch.length, 500);
});

test('saveLabels: a 500 returns false without throwing; nothing to change asks nothing', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = 'phc_test_token';
  t.mock.method(console, 'error', () => {});
  const calls = mockServices(t, censusAnswers(), 500);
  const census = await takeCensus(ENV, '30d');
  assert.equal(await saveLabels(census), false);
  assert.equal(calls.batches.length, 1);
  assert.equal(await saveLabels({ ...census, visitors: [] }), true);
  assert.equal(calls.batches.length, 1);
});

const sentKeys = () => redis.sets.filter((s) => s.key.startsWith('visitors:sent:'));

test('saveLabels: a second load inside PostHog’s delay does not send the same labels again', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = 'phc_test_token';
  const calls = mockServices(t, censusAnswers());
  // The stored labels stay stale between the two loads, as they do for the
  // few minutes PostHog takes to apply a $set.
  const census = await takeCensus(ENV, '30d');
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
  const census = await takeCensus(ENV, '30d');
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
  const census = await takeCensus(ENV, '30d');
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
  const census = await takeCensus(ENV, '30d');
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
  const got = await fetchVisitor(ENV, ID);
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
      steps: [{ kind: 'page', path: '/daily/x', seconds: null, depth: null }],
    },
    {
      sessionId: 's1',
      start: '2026-12-18T09:59:58.000000+05:30',
      seconds: 185,
      source: 'search',
      recording: true,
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
  const got = await fetchVisitor(ENV, ID);
  assert.deepEqual(got?.visitor.verdict, { kind: 'automated', why: 'outdated browser' });
});

test('fetchVisitor: probably the owner only through a recorded line', async (t) => {
  const answers = visitorAnswers([seenRow({ id: ID, ip: FAR, shared: [FAR] })]);
  mockServices(t, answers);
  assert.equal((await fetchVisitor(ENV, ID))?.visitor.mine, null);
  redis.store.set(ownerKey(FAR), 1);
  assert.equal((await fetchVisitor(ENV, ID))?.visitor.mine, 'probably you');
});

test('fetchVisitor: an unknown id is null', async (t) => {
  mockServices(t, visitorAnswers([]));
  assert.equal(await fetchVisitor(ENV, 'nobody'), null);
});
