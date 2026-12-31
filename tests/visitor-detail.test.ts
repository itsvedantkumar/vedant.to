// lib/visitors/detail.ts: everything known about one visitor for its page.
// PostHog, RDAP and DNS-over-HTTPS are a stubbed fetch; ids, addresses and
// names are invented (public addresses: documentation ranges are refused as
// not public). The network shown is the one stored at the visit: proxycheck
// is never asked.
import { afterEach, beforeEach, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { stub } from '@/tests/alias-hook.mjs';
import { setRedis } from '@/tests/fakes/redis';
import { VisitorRedis } from '@/tests/helpers/fake-visitor-redis';

stub('@/lib/redis', '@/tests/fakes/redis');

// Dynamic: the stub has to be in place before lib/visitors/whois loads.
const { visitorDetail } = await import('@/lib/visitors/detail');
const { visitorName } = await import('@/lib/visitors/labels');
const { clearHogQLCache } = await import('@/lib/posthog/query');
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

const ENV = { key: 'phx_detail_test', projectId: '4242' };
const NOW = '2026-12-19T02:00:00.000000+05:30';
const ID = '01a28d09-0000-7000-8000-00000000d001';
const TWIN = '01a28d09-0000-7000-8000-00000000d002';

const RELAY = '1.1.1.3';
const HOME = '1.1.1.1';

/** One `activitySql` row in the query's order (lib/visitors/query.ts). */
function activityRow(id: string, dayList: string[]): unknown[] {
  return [
    id,
    '2026-12-03T10:00:00.000000+05:30',
    '2026-12-18T10:05:00.000000+05:30',
    1,
    dayList.length,
    2,
    3,
    1,
    2,
    5,
    ['/', '/quotes'],
    ['/', '/quotes'],
    dayList,
    [RELAY],
    '2026-12-03T10:00:00.000000+05:30',
    [[], []],
    [[], []],
    [[], []],
    [],
    [[], []],
    [[], []],
    '2026-12-19',
    2,
    NOW,
  ];
}

/** The person as the visit stamped it: a VPN, with the home line behind it. */
const PERSON: Record<string, unknown> = {
  visitor_kind: 'reader',
  net_ip: RELAY,
  net_name: 'example broadband',
  net_kind: 'line',
  net_asn: 'AS64500',
  net_city: 'Example Home',
  net_region: 'Example Home Region',
  net_country: 'India',
  net_cc: 'IN',
  net_rc: 'XX',
  net_lat: '12.9716',
  net_lon: '77.5946',
  via_name: 'example vpn',
  via_kind: 'vpn',
  real_ip: HOME,
  $os: 'Mac OS X',
  $geoip_city_name: 'Example Exit',
  $geoip_subdivision_1_name: 'Example Exit Region',
  $geoip_country_code: 'NL',
  $geoip_country_name: 'Netherlands',
  $geoip_postal_code: '1012',
  $geoip_latitude: 52.3676,
  $geoip_longitude: 4.9041,
  $geoip_accuracy_radius: 20,
  edge_city: 'Example Edge City',
  edge_region: 'Example Edge Region',
  edge_country: 'NL',
  edge_postal: '1011',
  edge_lat: '52.37',
  edge_lon: '4.89',
  device_platform_version: '26.4.1',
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
  $creator_event_uuid: 'x',
};

const personRow = (id: string, props: Record<string, unknown>) => [
  id,
  ...PEOPLE_KEYS.map((key) => props[key] ?? null),
];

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

function answers(
  person: Record<string, unknown> = PERSON
): Map<string, unknown[][] | number> {
  return new Map<string, unknown[][] | number>([
    [activitySql('30d', 'one'), [activityRow(ID, ['2026-12-03', '2026-12-18'])]],
    [TIMELINE_SQL, TIMELINE],
    [SESSIONS_SQL, [['s1', '2026-12-18T09:59:58.000000+05:30', 60, 'Direct', '$direct']]],
    [RECORDINGS_SQL, []],
    [PERSON_SQL, [[JSON.stringify(person)]]],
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
    // The read over the range, for the links.
    [
      activitySql('30d'),
      [activityRow(ID, ['2026-12-03', '2026-12-18']), activityRow(TWIN, ['2026-12-11'])],
    ],
    [peopleSql('30d'), [personRow(ID, person), personRow(TWIN, PERSON)]],
    [arrivalsSql('30d'), []],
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

type Calls = {
  sql: string[];
  values: unknown[];
  rdap: string[];
  ptr: string[];
  proxycheck: number;
};

function mockServices(
  t: TestContext,
  map: Map<string, unknown[][] | number>,
  rdap: (ip: string) => Response = (ip) =>
    ip === HOME ? Response.json(RDAP_HOME) : new Response('busy', { status: 503 })
): Calls {
  const calls: Calls = { sql: [], values: [], rdap: [], ptr: [], proxycheck: 0 };
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (url.hostname === 'proxycheck.io') {
      calls.proxycheck++;
      return Response.json({ status: 'ok' });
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

beforeEach(() => {
  clearHogQLCache();
  setRedis(new VisitorRedis());
});
afterEach(() => setRedis(null));

test('visitorDetail: who they are, every property, each source’s place and each address’s owner', async (t) => {
  const calls = mockServices(t, answers());
  const got = await visitorDetail(ENV, ID, '30d');
  assert.ok(got);

  // The id reaches PostHog as a value only; no network is looked up.
  assert.ok(calls.sql.every((sql) => !sql.includes(ID)));
  assert.equal(calls.proxycheck, 0);
  assert.equal(got.visitor.kind, 'reader');
  assert.equal(got.now, NOW);
  assert.equal(got.name, visitorName(ID));
  assert.equal(got.visitor.id, ID);
  assert.equal(got.visitor.osVersion, '26.4.1');
  assert.deepEqual(got.sameAs, [
    { id: TWIN, name: visitorName(TWIN), why: 'fingerprint+address' },
  ]);
  // Two days of its own and one of its twin's.
  assert.equal(got.visitor.loyalty, 'regular');

  // Behind the VPN, the visit took the network of the address WebRTC saw.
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
      address: HOME,
      city: 'Example Home',
      region: 'Example Home Region',
      country: 'India',
      postal: null,
      lat: 12.9716,
      lon: 77.5946,
      radiusKm: null,
      osm: 'https://www.openstreetmap.org/?mlat=12.9716&mlon=77.5946#map=11/12.9716/77.5946',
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

  const keys = (group: keyof typeof got.properties) =>
    got.properties[group].map((p) => p.key);
  assert.deepEqual(got.properties.device, [
    { key: 'device_gpu', value: 'Apple M5' },
    { key: 'device_memory_gb', value: '16' },
    { key: 'device_platform_version', value: '26.4.1' },
  ]);
  assert.deepEqual(got.properties.display, [{ key: 'device_pixel_ratio', value: '2' }]);
  assert.deepEqual(keys('network'), [
    'connection',
    'edge_city',
    'edge_country',
    'edge_lat',
    'edge_lon',
    'edge_postal',
    'edge_region',
    'net_asn',
    'net_cc',
    'net_city',
    'net_country',
    'net_ip',
    'net_kind',
    'net_lat',
    'net_lon',
    'net_name',
    'net_rc',
    'net_region',
    'webrtc_ips',
  ]);
  assert.deepEqual(got.properties.fingerprint, [
    { key: 'fp_canvas', value: '1a2b3c4d' },
    { key: 'fp_id', value: 'fp-shared' },
  ]);
  assert.deepEqual(got.properties.prefs, [{ key: 'prefers_dark', value: 'true' }]);
  assert.deepEqual(got.properties.intl, [{ key: 'intl_locale', value: 'en-IN' }]);
  assert.deepEqual(got.properties.arrival, [{ key: 'arrival_ref', value: '$direct' }]);
  assert.ok(keys('other').includes('visitor_kind'));
  assert.ok(keys('other').includes('$geoip_latitude'));

  assert.deepEqual(
    got.visits.map((v) => [v.sessionId, v.webrtcIps]),
    [['s1', [RELAY, HOME]]]
  );
});

test('visitorDetail: a forged point on the person makes no map link', async (t) => {
  mockServices(t, answers({ ...PERSON, net_lat: 'javascript:alert(1)' }));
  const got = await visitorDetail(ENV, ID, '30d');
  const proxycheck = got?.places.find((p) => p.source === 'proxycheck');
  assert.equal(proxycheck?.city, 'Example Home');
  assert.equal(proxycheck?.lat, null);
  assert.equal(proxycheck?.osm, null);
});

test('visitorDetail: an unknown id is null', async (t) => {
  const map = answers();
  map.set(activitySql('30d', 'one'), []);
  mockServices(t, map);
  assert.equal(await visitorDetail(ENV, 'nobody', '30d'), null);
});

test('visitorDetail: a failed read costs only the links; a failed owner lookup only its row', async (t) => {
  const lines: string[] = [];
  t.mock.method(console, 'error', (line: string) => lines.push(line));
  const map = answers();
  map.set(activitySql('30d'), 500);
  mockServices(t, map, () => new Response('down', { status: 503 }));
  const got = await visitorDetail(ENV, ID, '30d');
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
  const calls = mockServices(t, answers({ ...PERSON, webrtc_ips: forged }));
  const got = await visitorDetail(ENV, ID, '30d');
  assert.ok(got);
  assert.equal(calls.rdap.length, 4);
  assert.equal(calls.ptr.length, 4);
  assert.equal(calls.rdap[0], RELAY);
});

test('visitorDetail: a failed visitor query rejects, as the page’s error line expects', async (t) => {
  const map = answers();
  map.set(PERSON_SQL, 500);
  mockServices(t, map);
  await assert.rejects(visitorDetail(ENV, ID, '30d'));
});
