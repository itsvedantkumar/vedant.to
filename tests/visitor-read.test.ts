// lib/visitors/read.ts: every visitor of a range as PostHog holds them. Three
// queries (activity, people, arrivals) joined by id; labels only read, never
// decided here. PostHog is a stubbed fetch answering by SQL text; ids,
// addresses and networks are invented (public addresses: documentation
// ranges are refused as not public).
import { beforeEach, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { clearHogQLCache, PostHogQueryError } from '@/lib/posthog/query';
import { readVisitors, visitorOf } from '@/lib/visitors/read';
import {
  PEOPLE_KEYS,
  activitySql,
  arrivalsSql,
  peopleSql,
  type PeopleKey,
} from '@/lib/visitors/query';

const ENV = { key: 'phx_read_test', projectId: '4242' };
const NOW = '2026-12-19T21:15:05.890901+05:30';

/**
 * How PostHog answers a `sumMapIf` or `maxMapIf` column: a pair of arrays,
 * keys then values (ClickHouse's `Tuple(Array(K), Array(V))`). Pinned from
 * `activitySql('90d')` and `arrivalsSql('90d')` run against the live project
 * on 2026-12-19; keys and values here are invented.
 */
const SHAPE = {
  /** `Tuple(Array(Nullable(String)), Array(Float64))`: seconds per page left. */
  byPath: [
    ['/', '/blog'],
    [41.628, 5.897],
  ],
  /** `Tuple(Array(Nullable(Int64)), Array(UInt64))`: `is_cur × 100000 + bucket`. */
  byBucket: [
    [100080, 100082, 85],
    [2, 8, 1],
  ],
  /** `Tuple(Array(String), Array(UInt64))`: channel, a newline, then the site. */
  bySource: [
    ['Direct\n$direct', 'Referral\nnews.example.com'],
    [1, 2],
  ],
  /** A visitor with nothing to count. */
  none: [[], []],
};

/** One `activitySql` row in its column order. */
function activityRow(id: string, over: Record<number, unknown> = {}): unknown[] {
  const row: unknown[] = [
    id,
    '2026-12-03T10:00:00.000000+05:30',
    '2026-12-18T10:05:00.000000+05:30',
    1,
    2, // days
    3, // sessions
    4, // script page views
    1, // clicks
    2, // server page views
    9, // script events
    ['/', '/blog'],
    ['/', '/blog', '/about'],
    ['2026-12-03', '2026-12-18'],
    ['1.1.1.3'],
    '2026-12-03T10:00:00.000000+05:30',
    SHAPE.byPath,
    [
      ['/', '/blog'],
      [1, -1],
    ],
    SHAPE.byBucket,
    ['/blog'],
    [['/blog'], [1.5]],
    [['/blog'], [2]],
    '2026-12-19',
    21,
    NOW,
  ];
  for (const [i, v] of Object.entries(over)) row[Number(i)] = v;
  return row;
}

function personRow(id: string, props: Partial<Record<PeopleKey, unknown>>): unknown[] {
  return [id, ...PEOPLE_KEYS.map((key) => props[key] ?? null)];
}

const ARRIVAL = (id: string) => [
  id,
  'Referral',
  'news.example.com',
  120,
  SHAPE.byBucket,
  [[100080], [90.5]],
  SHAPE.bySource,
];

const READER = {
  visitor_kind: 'reader',
  net_ip: '1.1.1.3',
  net_name: 'example broadband',
  net_kind: 'line',
  net_asn: 'AS64500',
  net_city: 'Example Home',
  net_region: 'Example Region',
  net_country: 'India',
  net_cc: 'IN',
  net_rc: 'KA',
  net_lat: '12.9716',
  net_lon: '77.5946',
  via_name: 'example vpn',
  via_kind: 'vpn',
  real_ip: '1.1.1.1',
  $os: 'Mac OS X',
  $os_version: '10.15.7',
  $browser: 'Chrome',
  $browser_version: 143,
  $device_type: 'Desktop',
  $screen_width: 1470,
  $screen_height: 956,
  $geoip_city_name: 'Example Exit',
  $geoip_subdivision_1_code: 'DL',
  $geoip_accuracy_radius: 20,
  $geoip_latitude: 52.37,
  edge_city: 'Example Edge City',
  edge_lat: '52.37',
  intl_zone: 'Asia/Kolkata',
  languages: 'en-IN, hi',
  accept_language: 'fr-FR,fr;q=0.9',
  device_platform_version: '26.4.1',
  fp_id: 'fp-1',
  webrtc_ips: '1.1.1.3, 1.1.1.1, 10.0.0.2',
  visitor_loyalty: 'first-time',
  visitor_reads: 'blog',
};

function mockPostHog(t: TestContext, answers: Map<string, unknown[][] | number>) {
  const asked: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const { query } = JSON.parse(String(init.body));
    asked.push(query.query);
    const answer = answers.get(query.query);
    if (answer === undefined)
      throw new Error(`unexpected query: ${query.query.slice(0, 60)}`);
    if (typeof answer === 'number') return new Response('no', { status: answer });
    return Response.json({ results: answer });
  });
  return asked;
}

function answersOf(
  activity: unknown[][],
  people: unknown[][],
  arrivals: unknown[][] = []
): Map<string, unknown[][] | number> {
  return new Map<string, unknown[][] | number>([
    [activitySql('30d'), activity],
    [peopleSql('30d'), people],
    [arrivalsSql('30d'), arrivals],
  ]);
}

beforeEach(() => clearHogQLCache());

test('readVisitors: the three queries joined by id, labels read as stored', async (t) => {
  const asked = mockPostHog(
    t,
    answersOf([activityRow('a')], [personRow('a', READER)], [ARRIVAL('a')])
  );
  const read = await readVisitors(ENV, '30d');
  assert.deepEqual(
    asked.sort(),
    [activitySql('30d'), arrivalsSql('30d'), peopleSql('30d')].sort()
  );
  assert.equal(read.now, NOW);
  assert.equal(read.today, '2026-12-19');
  assert.equal(read.hourNow, 21);

  const [v] = read.visitors;
  assert.equal(v.kind, 'reader');
  assert.equal(v.yourWifi, false);
  assert.equal(v.ip, '1.1.1.3');
  // The stored network is the real one; the VPN it was found behind is `via`.
  assert.deepEqual(v.network, {
    name: 'example broadband',
    kind: 'line',
    asn: 'AS64500',
    org: null,
    place: {
      city: 'Example Home',
      region: 'Example Region',
      regionCode: 'KA',
      country: 'India',
      countryCode: 'IN',
      lat: 12.9716,
      lon: 77.5946,
    },
  });
  assert.deepEqual(v.via, { name: 'example vpn', kind: 'vpn', asn: null, org: null });
  assert.equal(v.realIp, '1.1.1.1');
  // WebRTC's public addresses other than the one seen; private ones never.
  assert.deepEqual(v.realIps, ['1.1.1.1']);
  assert.equal(v.city, 'Example Exit');
  assert.equal(v.regionCode, 'DL');
  assert.equal(v.placeRadiusKm, 20);
  assert.deepEqual(v.edge, {
    city: 'Example Edge City',
    region: null,
    country: null,
    postal: null,
    lat: 52.37,
    lon: null,
  });
  assert.equal(v.osVersion, '26.4.1');
  assert.equal(v.browserVersion, 143);
  assert.equal(v.language, 'en-IN');
  assert.equal(v.zone, 'Asia/Kolkata');
  assert.equal(v.script, 'ran');
  assert.equal(v.views, 4);
  assert.equal(v.sessions, 3);
  assert.deepEqual(v.paths, ['/', '/blog']);
  // A page never measured for depth (-1) has none.
  assert.deepEqual(v.reading, [
    { path: '/', seconds: 41.628, depth: 1 },
    { path: '/blog', seconds: 5.897, depth: null },
  ]);
  assert.equal(v.reads, 'blog');
  assert.equal(v.source, 'other sites');
  assert.equal(v.sourceSite, 'news.example.com');
  assert.equal(v.seconds, 120);
  assert.deepEqual(v.groups, {
    loyalty: 'first-time',
    reads: 'blog',
    depth: null,
    source: null,
  });
  assert.deepEqual(v.window, {
    views: new Map([
      [100080, 2],
      [100082, 8],
      [85, 1],
    ]),
    pages: ['/blog'],
    scroll: new Map([['/blog', { sum: 1.5, n: 2 }]]),
    visits: new Map([
      [100080, 2],
      [100082, 8],
      [85, 1],
    ]),
    seconds: new Map([[100080, 90.5]]),
    sources: new Map([
      ['Direct\n$direct', 1],
      ['Referral\nnews.example.com', 2],
    ]),
  });
});

test('readVisitors: no activity, no visitor; no person, no label', async (t) => {
  mockPostHog(
    t,
    answersOf(
      [activityRow('new', { 15: SHAPE.none, 16: SHAPE.none, 17: SHAPE.none })],
      [personRow('gone', READER)]
    )
  );
  const { visitors } = await readVisitors(ENV, '30d');
  assert.deepEqual(
    visitors.map((v) => [v.id, v.kind, v.network, v.source]),
    [['new', null, null, 'other']]
  );
  assert.deepEqual(visitors[0].reading, []);
  assert.deepEqual(visitors[0].window.views, new Map());
  assert.deepEqual(visitors[0].window.visits, new Map());
});

test('visitorOf: a reader the script never reported is counted from the server', () => {
  const ua =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
  const row = activityRow('blocked', { 4: 2, 5: 0, 6: 0, 7: 0, 8: 5, 9: 0 });
  const props = { visitor_kind: 'reader', $raw_user_agent: ua };
  const v = visitorOf(props, row, undefined);
  assert.equal(v.script, 'blocked');
  assert.equal(v.views, 5);
  assert.deepEqual(v.paths, ['/', '/blog', '/about']);
  // The server knows no sessions: one a day.
  assert.equal(v.sessions, 2);
  assert.deepEqual([v.os, v.browser, v.deviceType], ['iOS', 'Mobile Safari', 'Mobile']);
  assert.equal(v.userAgent, ua);
  // A browser that reported (`scripted`) ran the script, though no event of it arrived.
  assert.equal(visitorOf({ ...props, scripted: 'true' }, row, undefined).script, 'ran');
  assert.equal(visitorOf({ ...props, scripted: true }, row, undefined).script, 'ran');
});

test('visitorOf: a forged point on the person is no number, so no point', () => {
  const props = { ...READER, net_lat: 'javascript:alert(1)' };
  const v = visitorOf(props, activityRow('a'), undefined);
  assert.equal(v.network?.place?.city, 'Example Home');
  assert.equal(v.network?.place?.lat, null);
});

test('visitorOf: a kind PostHog holds that is not one of the four reads as unlabelled', () => {
  for (const kind of ['person', '', 'automated ', null]) {
    assert.equal(
      visitorOf({ visitor_kind: kind }, activityRow('x'), undefined).kind,
      null
    );
  }
  assert.equal(
    visitorOf({ visitor_kind: 'quick look' }, activityRow('x'), undefined).kind,
    'quick look'
  );
  assert.equal(
    visitorOf({ your_wifi: 'true' }, activityRow('x'), undefined).yourWifi,
    true
  );
  // Without a languages list, the first language the requests accepted.
  assert.equal(
    visitorOf({ accept_language: 'fr-FR,fr;q=0.9' }, activityRow('x'), undefined)
      .language,
    'fr-FR'
  );
});

test('readVisitors: ids with one fingerprint and one address are linked, loyalty by both', async (t) => {
  const twin = { visitor_kind: 'reader', fp_id: 'fp-1' };
  mockPostHog(
    t,
    answersOf(
      [
        activityRow('a', { 12: ['2026-12-03', '2026-12-18'], 13: ['1.1.1.5'] }),
        activityRow('b', { 12: ['2026-12-11'], 13: ['1.1.1.5'] }),
        // V's own browser on the same address and fingerprint links to nobody.
        activityRow('me', { 13: ['1.1.1.5'] }),
      ],
      [
        personRow('a', twin),
        personRow('b', twin),
        personRow('me', { ...twin, visitor_kind: 'you' }),
      ]
    )
  );
  const { visitors } = await readVisitors(ENV, '30d');
  assert.deepEqual(
    visitors.map((v) => [v.id, v.sameAs.map((s) => s.id), v.loyalty]),
    [
      ['a', ['b'], 'regular'],
      ['b', ['a'], 'regular'],
      ['me', [], 'came-back'],
    ]
  );
});

test('readVisitors: when the server began counting, and whether the range starts before', async (t) => {
  mockPostHog(
    t,
    answersOf(
      [
        activityRow('a', { 14: '2026-12-10T10:00:00.000000+05:30' }),
        activityRow('b', { 14: '2026-12-05T10:00:00.000000+05:30' }),
        // No server page view: its column means nothing.
        activityRow('c', { 8: 0, 14: '1970-01-01T05:30:00.000000+05:30' }),
      ],
      []
    )
  );
  const { serverSince } = await readVisitors(ENV, '30d');
  assert.deepEqual(serverSince, { at: '2026-12-05T10:00:00.000000+05:30', clips: true });
});

test('readVisitors: a read that reaches its limit says so in the log', async (t) => {
  const logged: string[] = [];
  t.mock.method(console, 'error', (line: string) => logged.push(line));
  const rows = Array.from({ length: 5000 }, (_, i) => activityRow(`v${i}`));
  const answers = answersOf(rows.slice(1), []);
  mockPostHog(t, answers);
  await readVisitors(ENV, '30d');
  assert.deepEqual(logged, []);
  clearHogQLCache();
  answers.set(activitySql('30d'), rows);
  await readVisitors(ENV, '30d');
  assert.deepEqual(logged, ['analytics: only the newest 5000 visitors were read']);
});

test('readVisitors: one failed query rejects; a reload within a minute asks PostHog nothing', async (t) => {
  const answers = answersOf([activityRow('a')], [personRow('a', READER)]);
  answers.set(peopleSql('30d'), 500);
  const asked = mockPostHog(t, answers);
  await assert.rejects(readVisitors(ENV, '30d'), PostHogQueryError);
  answers.set(peopleSql('30d'), [personRow('a', READER)]);
  const first = await readVisitors(ENV, '30d');
  const before = asked.length;
  const again = await readVisitors(ENV, '30d');
  assert.equal(asked.length, before);
  assert.deepEqual(again.visitors, first.visitors);
});
