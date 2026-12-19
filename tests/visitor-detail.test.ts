// lib/visitors/detail.ts: everything known about one visitor for its page.
// PostHog, proxycheck, RDAP and DNS-over-HTTPS are a stubbed fetch; ids,
// addresses and names are invented (public addresses: documentation ranges are
// refused as not public).
import { afterEach, beforeEach, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { stub } from '@/tests/alias-hook.mjs';
import { setRedis } from '@/tests/fakes/redis';
import { VisitorRedis } from '@/tests/helpers/fake-visitor-redis';

stub('@/lib/redis', '@/tests/fakes/redis');

// Dynamic: the stub has to be in place before lib/visitors/network loads.
const { visitorDetail } = await import('@/lib/visitors/detail');
const { visitorName } = await import('@/lib/visitors/labels');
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

const ENV = { key: 'phx_detail_test', projectId: '4242' };
const NOW = '2026-12-19T02:00:00.000000+05:30';
/** The site's pages (lib/dashboard/page-titles.ts `sitePages`). */
const PAGES: ReadonlySet<string> = new Set(['/', '/quotes']);
const ID = '01a28d09-0000-7000-8000-00000000d001';
const TWIN = '01a28d09-0000-7000-8000-00000000d002';

const RELAY = '1.1.1.3';
const HOME = '1.1.1.1';

/** proxycheck v3 entries, in its real shape. */
const NETS: Record<string, unknown> = {
  [RELAY]: {
    network: {
      asn: 'AS64502',
      provider: 'Example CDN',
      organisation: null,
      type: 'Hosting',
    },
    detections: { vpn: true, proxy: false, tor: false, hosting: true },
    operator: { name: 'Example VPN' },
    location: {
      city_name: 'Example Exit',
      region_name: 'Example Exit Region',
      country_name: 'Netherlands',
      country_code: 'NL',
    },
  },
  [HOME]: {
    network: {
      asn: 'AS64500',
      provider: 'Example Broadband Ltd',
      organisation: null,
      type: 'Residential',
    },
    detections: { vpn: false, proxy: false, tor: false, hosting: false },
    operator: null,
    location: {
      city_name: 'Example Home',
      region_name: 'Example Home Region',
      country_name: 'India',
      country_code: 'IN',
    },
  },
};

/** One `seen` row in the query's order (lib/visitors/query.ts). */
function seenRow(id: string, ip: string, dayList: string[]): unknown[] {
  return [
    id,
    '2026-12-03T10:00:00.000000+05:30',
    '2026-12-18T10:05:00.000000+05:30',
    1,
    2,
    dayList.length,
    3,
    1,
    ip,
    'Example Exit',
    'Example Exit Region',
    'NL',
    'Netherlands',
    'Europe/Amsterdam',
    'Asia/Kolkata',
    'Desktop',
    null,
    'Mac OS X',
    '10.15.7',
    'Chrome',
    143,
    'en-IN',
    1470,
    956,
    null,
    'Regular',
    '',
    ['/', '/quotes'],
    [],
    20,
    2,
    5,
    'Example Edge City',
    'Example Edge Region',
    '1011',
    '52.37',
    '4.89',
    52.3676,
    4.9041,
    ['/', '/quotes'],
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    'true',
    dayList,
    '1012',
    'NL',
    // It also sent its facts.
    1,
    '2026-12-03T10:00:00.000000+05:30',
    NOW,
  ];
}

/** One `profiles` row in the query's order. */
function profileRow(id: string, webrtc = `${RELAY}, ${HOME}`): unknown[] {
  return [
    id,
    null,
    ...Array<null>(11).fill(null),
    null,
    '26.4.1',
    'arm',
    'Apple M5',
    16,
    10,
    'en-IN, hi',
    '4g',
    0,
    2,
    'fp-shared',
    0.4,
    webrtc,
    null,
  ];
}

const PERSON = {
  device_gpu: 'Apple M5',
  device_memory_gb: 16,
  device_pixel_ratio: 2,
  fp_id: 'fp-shared',
  fp_canvas: '1a2b3c4d',
  webrtc_ips: `${RELAY}, ${HOME}`,
  connection: '4g',
  prefers_dark: true,
  intl_locale: 'en-IN',
  arrival_ref: '$direct',
  edge_city: 'Example Edge City',
  visitor_kind: 'person',
  $creator_event_uuid: 'x',
};

const TIMELINE = [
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
    `${RELAY}, ${HOME}`,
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
    null,
  ],
];

function answers(): Map<string, unknown[][] | number> {
  return new Map<string, unknown[][] | number>([
    [seenSql('one'), [seenRow(ID, RELAY, ['2026-12-03', '2026-12-18'])]],
    [readingSql('one'), []],
    [profilesSql('one'), [profileRow(ID)]],
    [TIMELINE_SQL, TIMELINE],
    [SESSIONS_SQL, [['s1', '2026-12-18T09:59:58.000000+05:30', 60, 'Direct', '$direct']]],
    [RECORDINGS_SQL, []],
    [CHROME_SQL, [['2026-12-01', 143]]],
    [PERSON_SQL, [[JSON.stringify(PERSON)]]],
    [
      ADDRESSES_SQL,
      [
        [
          RELAY,
          '2026-12-10T10:00:00.000000+05:30',
          '2026-12-18T10:05:00.000000+05:30',
          9,
        ],
        [HOME, '2026-12-03T10:00:00.000000+05:30', '2026-12-05T10:00:00.000000+05:30', 4],
      ],
    ],
    [
      JA4_SQL,
      [
        [
          't13d1516h2_8daaf6152771_02713d6af862',
          '2026-12-03T10:00:00.000000+05:30',
          NOW,
          6,
        ],
      ],
    ],
    // The census over the range, for the links.
    [
      seenSql('30d'),
      [
        seenRow(ID, RELAY, ['2026-12-03', '2026-12-18']),
        seenRow(TWIN, RELAY, ['2026-12-11']),
      ],
    ],
    [profilesSql(), [profileRow(ID), profileRow(TWIN)]],
    [readingSql('30d'), []],
    [arrivalsSql(), []],
    [
      linksSql('30d'),
      [
        [ID, RELAY, `${RELAY}, ${HOME}`, null],
        [TWIN, RELAY, null, null],
      ],
    ],
  ]);
}

const RDAP_HOME = {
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

type Calls = { sql: string[]; values: unknown[]; rdap: string[]; ptr: string[] };

function mockServices(
  t: TestContext,
  map: Map<string, unknown[][] | number>,
  rdap: (ip: string) => Response = (ip) =>
    ip === HOME ? Response.json(RDAP_HOME) : new Response('busy', { status: 503 })
): Calls {
  const calls: Calls = { sql: [], values: [], rdap: [], ptr: [] };
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.hostname === 'proxycheck.io') {
      const ips = (new URLSearchParams(String(init.body)).get('ips') ?? '').split(',');
      return Response.json({
        status: 'ok',
        ...Object.fromEntries(ips.filter((ip) => NETS[ip]).map((ip) => [ip, NETS[ip]])),
      });
    }
    if (url.hostname === 'rdap.org') {
      const ip = url.pathname.replace('/ip/', '');
      calls.rdap.push(ip);
      return rdap(ip);
    }
    if (url.hostname === 'cloudflare-dns.com') {
      calls.ptr.push(url.searchParams.get('name') ?? '');
      const home = url.searchParams.get('name') === '1.1.1.1.in-addr.arpa';
      return Response.json(
        home
          ? { Status: 0, Answer: [{ type: 12, data: 'host-1.example.net.' }] }
          : { Status: 3 }
      );
    }
    const { query } = JSON.parse(String(init.body));
    calls.sql.push(query.query);
    calls.values.push(query.values);
    const answer = map.get(query.query);
    if (answer === undefined)
      throw new Error(`unexpected query: ${query.query.slice(0, 80)}`);
    if (typeof answer === 'number') return new Response('no', { status: answer });
    return Response.json({ results: answer });
  });
  return calls;
}

beforeEach(() => setRedis(new VisitorRedis()));
afterEach(() => setRedis(null));

test('visitorDetail: who they are, every property, each source’s place and each address’s owner', async (t) => {
  const calls = mockServices(t, answers());
  const got = await visitorDetail(ENV, ID, '30d', PAGES);
  assert.ok(got);

  // The id reaches PostHog as a value only.
  assert.ok(calls.sql.every((sql) => !sql.includes(ID)));
  assert.equal(got.now, NOW);
  assert.equal(got.name, visitorName(ID));
  assert.equal(got.visitor.id, ID);
  assert.equal(got.visitor.osVersion, '26.4.1');
  assert.deepEqual(got.sameAs, [
    { id: TWIN, name: visitorName(TWIN), why: 'fingerprint+address' },
  ]);
  // Two days of its own and one of its twin's.
  assert.equal(got.visitor.loyalty, 'regular');

  // Behind the VPN, the address WebRTC saw is the real one.
  assert.deepEqual(got.visitor.realIps, [HOME]);
  assert.equal(got.visitor.realIp, HOME);
  assert.equal(got.visitor.network?.name, 'example broadband');
  assert.equal(got.visitor.via?.name, 'example vpn');

  assert.deepEqual(got.places, [
    {
      source: 'posthog',
      address: RELAY,
      city: 'Example Exit',
      region: 'Example Exit Region',
      country: 'Netherlands',
      postal: '1012',
      lat: 52.3676,
      lon: 4.9041,
      radiusKm: 20,
      osm: 'https://www.openstreetmap.org/?mlat=52.3676&mlon=4.9041#map=11/52.3676/4.9041',
    },
    {
      source: 'proxycheck',
      address: RELAY,
      city: 'Example Exit',
      region: 'Example Exit Region',
      country: 'Netherlands',
      postal: null,
      lat: null,
      lon: null,
      radiusKm: null,
      osm: null,
    },
    {
      source: 'proxycheck',
      address: HOME,
      city: 'Example Home',
      region: 'Example Home Region',
      country: 'India',
      postal: null,
      lat: null,
      lon: null,
      radiusKm: null,
      osm: null,
    },
    {
      source: 'vercel',
      address: RELAY,
      city: 'Example Edge City',
      region: 'Example Edge Region',
      country: 'NL',
      postal: '1011',
      lat: 52.37,
      lon: 4.89,
      radiusKm: null,
      osm: 'https://www.openstreetmap.org/?mlat=52.37&mlon=4.89#map=11/52.37/4.89',
    },
  ]);

  // RDAP for the VPN's address failed and it has no reverse name: left out.
  assert.deepEqual(calls.rdap.sort(), [HOME, RELAY].sort());
  assert.deepEqual(got.owners, [
    {
      ip: HOME,
      real: true,
      owner: {
        org: 'Example Broadband Ltd',
        netName: 'EXAMPLE-BB-NET',
        range: '1.1.1.0–1.1.1.255',
        country: 'IN',
        hostname: 'host-1.example.net',
      },
    },
  ]);

  assert.deepEqual(got.addresses, [
    {
      ip: RELAY,
      first: '2026-12-10T10:00:00.000000+05:30',
      last: '2026-12-18T10:05:00.000000+05:30',
      events: 9,
    },
    {
      ip: HOME,
      first: '2026-12-03T10:00:00.000000+05:30',
      last: '2026-12-05T10:00:00.000000+05:30',
      events: 4,
    },
  ]);
  assert.deepEqual(got.ja4, [
    {
      value: 't13d1516h2_8daaf6152771_02713d6af862',
      first: '2026-12-03T10:00:00.000000+05:30',
      last: NOW,
      count: 6,
    },
  ]);

  assert.deepEqual(got.properties, {
    device: [
      { key: 'device_gpu', value: 'Apple M5' },
      { key: 'device_memory_gb', value: '16' },
    ],
    display: [{ key: 'device_pixel_ratio', value: '2' }],
    network: [
      { key: 'connection', value: '4g' },
      { key: 'edge_city', value: 'Example Edge City' },
      { key: 'webrtc_ips', value: `${RELAY}, ${HOME}` },
    ],
    fingerprint: [
      { key: 'fp_canvas', value: '1a2b3c4d' },
      { key: 'fp_id', value: 'fp-shared' },
    ],
    prefs: [{ key: 'prefers_dark', value: 'true' }],
    intl: [{ key: 'intl_locale', value: 'en-IN' }],
    arrival: [{ key: 'arrival_ref', value: '$direct' }],
    other: [
      { key: '$creator_event_uuid', value: 'x' },
      { key: 'visitor_kind', value: 'person' },
    ],
  });

  assert.deepEqual(
    got.visits.map((v) => [v.sessionId, v.webrtcIps]),
    [['s1', [RELAY, HOME]]]
  );
});

test('visitorDetail: an unknown id is null', async (t) => {
  const map = answers();
  map.set(seenSql('one'), []);
  mockServices(t, map);
  assert.equal(await visitorDetail(ENV, 'nobody', '30d', PAGES), null);
});

test('visitorDetail: a failed census costs only the links; a failed owner lookup only its row', async (t) => {
  const lines: string[] = [];
  t.mock.method(console, 'error', (line: string) => lines.push(line));
  const map = answers();
  map.set(seenSql('30d'), 500);
  mockServices(t, map, () => new Response('down', { status: 503 }));
  const got = await visitorDetail(ENV, ID, '30d', PAGES);
  assert.ok(got);
  assert.deepEqual(got.sameAs, []);
  assert.equal(got.visitor.loyalty, 'came-back');
  // The home address still has its reverse name, so its row stays.
  assert.deepEqual(
    got.owners.map((o) => [o.ip, o.owner.org, o.owner.hostname]),
    [[HOME, null, 'host-1.example.net']]
  );
  assert.ok(
    lines.includes('analytics: visitor links failed (PostHogQueryError)'),
    lines.join('\n')
  );
  assert.ok(lines.every((line) => !line.includes(ID) && !line.includes(HOME)));
});

test('visitorDetail: a forged list of 700 WebRTC addresses costs at most four owner lookups', async (t) => {
  const forged = Array.from(
    { length: 700 },
    (_, i) => `1.2.${Math.floor(i / 250)}.${(i % 250) + 1}`
  ).join(', ');
  const map = answers();
  map.set(profilesSql('one'), [profileRow(ID, forged)]);
  const calls = mockServices(t, map);
  const got = await visitorDetail(ENV, ID, '30d', PAGES);
  assert.ok(got);
  assert.equal(calls.rdap.length, 4);
  assert.equal(calls.ptr.length, 4);
  assert.equal(calls.rdap[0], RELAY);
});

test('visitorDetail: a failed visitor query rejects, as the page’s error line expects', async (t) => {
  const map = answers();
  map.set(PERSON_SQL, 500);
  mockServices(t, map);
  await assert.rejects(visitorDetail(ENV, ID, '30d', PAGES));
});
