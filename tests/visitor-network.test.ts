// lib/visitors/network.ts: which addresses may be looked up, the proxycheck v3
// answer turned into a network, the 30-day cache, the per-load and per-day
// allowance, and failures that leave the cached part. Entries copy the shape of
// real proxycheck answers under public addresses (the documentation ranges are
// refused as not public).
import { afterEach, beforeEach, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { stub } from '@/tests/alias-hook.mjs';
import { setRedis } from '@/tests/fakes/redis';
import { VisitorRedis } from '@/tests/helpers/fake-visitor-redis';

stub('@/lib/redis', '@/tests/fakes/redis');
// Dynamic: the stub has to be in place before lib/visitors/network loads.

const { isPublicAddress, lookupNetworks } = await import('@/lib/visitors/network');

const KEY = 'pc-test-key-123';

type Entry = {
  network: {
    asn: string | null;
    provider: string | null;
    organisation: string | null;
    type: string | null;
  };
  detections: { proxy: boolean; vpn: boolean; tor: boolean; hosting: boolean };
  operator: null | { name: string };
};

function entry(
  provider: string,
  type: string,
  over: {
    organisation?: string;
    detections?: Partial<Entry['detections']>;
    operator?: string;
  } = {}
): Entry {
  return {
    network: {
      asn: 'AS64500',
      provider,
      organisation: over.organisation ?? provider,
      type,
    },
    detections: {
      proxy: false,
      vpn: false,
      tor: false,
      hosting: false,
      ...over.detections,
    },
    operator: over.operator ? { name: over.operator } : null,
  };
}

const RELAY = '1.1.1.10';
const SERVER = '1.1.1.20';
const LINE = '1.1.1.30';
const PHONE = '1.1.1.40';
const PROXY = '1.1.1.50';

const ENTRIES: Record<string, Entry> = {
  [RELAY]: entry('Akamai Technologies, Inc.', 'Hosting', {
    organisation: 'iCloud Private Relay',
    detections: { vpn: true, hosting: true },
    operator: 'iCloud',
  }),
  [SERVER]: entry('LogicWeb Inc.', 'Hosting', {
    organisation: 'LogicWeb Inc',
    detections: { vpn: true, hosting: true },
  }),
  [LINE]: entry('Excitel Broadband Private Limited', 'Business', {
    organisation: 'Verivoz',
  }),
  [PHONE]: entry('Reliance Jio Infocomm Limited', 'Wireless'),
  [PROXY]: entry('Example Hosting Ltd', 'Residential', { detections: { proxy: true } }),
};

let fake: VisitorRedis;
beforeEach(() => {
  fake = new VisitorRedis();
  setRedis(fake);
  process.env.PROXYCHECK_API_KEY = KEY;
});
afterEach(() => {
  setRedis(null);
  delete process.env.PROXYCHECK_API_KEY;
});

const today = () => new Date().toISOString().slice(0, 10);

/**
 * proxycheck stand-in: answers each asked address from ENTRIES, else as a home
 * line. Addresses travel in a POST form field `ips`: the live API refuses a GET
 * path of more than about 30 addresses with a 400.
 */
function mockProxycheck(
  t: TestContext,
  respond?: (url: URL) => Response
): { urls: URL[]; asked: string[][] } {
  const urls: URL[] = [];
  const asked: string[][] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    assert.equal(init.cache, 'no-store');
    assert.ok(init.signal instanceof AbortSignal);
    const url = new URL(String(input));
    urls.push(url);
    assert.equal(init.method, 'POST');
    assert.equal(url.pathname, '/v3/');
    const ips = (new URLSearchParams(String(init.body)).get('ips') ?? '').split(',');
    asked.push(ips);
    if (respond) return respond(url);
    const body: Record<string, unknown> = { status: 'ok' };
    for (const ip of ips) body[ip] = ENTRIES[ip] ?? entry('Example Net', 'Residential');
    body.query_time = 7;
    return Response.json(body);
  });
  return { urls, asked };
}

test('maps the five network shapes, first matching rule wins', async (t) => {
  const { urls, asked } = mockProxycheck(t);
  const got = await lookupNetworks([RELAY, SERVER, LINE, PHONE, PROXY]);
  assert.deepEqual(got.get(RELAY), {
    name: 'icloud private relay',
    kind: 'vpn',
    asn: 'AS64500',
    org: null,
  });
  assert.deepEqual(got.get(SERVER), {
    name: 'logicweb',
    kind: 'data-centre',
    asn: 'AS64500',
    org: null,
  });
  assert.deepEqual(got.get(LINE), {
    name: 'excitel',
    kind: 'line',
    asn: 'AS64500',
    org: 'verivoz',
  });
  assert.deepEqual(got.get(PHONE), {
    name: 'jio',
    kind: 'mobile',
    asn: 'AS64500',
    org: null,
  });
  assert.deepEqual(got.get(PROXY), {
    name: 'example hosting',
    kind: 'vpn',
    asn: 'AS64500',
    org: null,
  });
  assert.equal(urls.length, 1);
  assert.equal(urls[0].origin, 'https://proxycheck.io');
  assert.deepEqual(asked, [[RELAY, SERVER, LINE, PHONE, PROXY]]);
  assert.equal(urls[0].searchParams.get('key'), KEY);
});

test('results are cached for 30 days and a cache hit asks nothing', async (t) => {
  const { urls } = mockProxycheck(t);
  await lookupNetworks([LINE]);
  assert.deepEqual(fake.sets, [{ key: `visitors:net2:${LINE}`, ex: 2_592_000 }]);
  const again = await lookupNetworks([LINE, LINE]);
  assert.equal(urls.length, 1);
  assert.equal(again.get(LINE)?.name, 'excitel');
});

test('one answer’s networks are cached together, not one write after another', async (t) => {
  mockProxycheck(t);
  await lookupNetworks([LINE, PHONE, PROXY]);
  assert.equal(fake.sets.length, 3);
  assert.equal(fake.maxSetsInFlight, 3);
});

test('without a key the keyless form is used', async (t) => {
  delete process.env.PROXYCHECK_API_KEY;
  const { urls } = mockProxycheck(t);
  await lookupNetworks([LINE]);
  assert.equal(urls[0].search, '');
});

const many = (n: number, from = 0) =>
  Array.from({ length: n }, (_, i) => {
    const k = from + i;
    return `1.0.${Math.floor(k / 250)}.${(k % 250) + 1}`;
  });

test('150 misses make two requests, of 100 and 50, one after the other', async (t) => {
  const { asked } = mockProxycheck(t);
  const got = await lookupNetworks(many(150));
  assert.deepEqual(
    asked.map((a) => a.length),
    [100, 50]
  );
  assert.equal(got.size, 150);
  assert.equal(fake.store.get(`visitors:net:spent:${today()}`), 150);
  assert.deepEqual(fake.expires, [
    { key: `visitors:net:spent:${today()}`, seconds: 172_800 },
  ]);
});

test('the 201st miss of a load is not asked', async (t) => {
  const { asked } = mockProxycheck(t);
  const ips = many(201);
  const got = await lookupNetworks(ips);
  assert.equal(asked.flat().length, 200);
  assert.ok(!asked.flat().includes(ips[200]));
  assert.equal(got.has(ips[200]), false);
});

test('the day’s 600 lookups: a spent budget asks nothing, a nearly spent one asks what fits', async (t) => {
  const { asked } = mockProxycheck(t);
  fake.store.set(`visitors:net:spent:${today()}`, 600);
  assert.equal((await lookupNetworks(many(3))).size, 0);
  assert.equal(asked.length, 0);

  fake.store.set(`visitors:net:spent:${today()}`, 598);
  const got = await lookupNetworks(many(5));
  assert.deepEqual(asked, [many(2)]);
  assert.equal(got.size, 2);
});

test('Redis throwing asks nothing', async (t) => {
  const { asked } = mockProxycheck(t);
  fake.broken = true;
  assert.equal((await lookupNetworks([LINE])).size, 0);
  assert.equal(asked.length, 0);
});

test('without Redis, uncached lookups still run under the per-load cap', async (t) => {
  setRedis(null);
  const { asked } = mockProxycheck(t);
  const got = await lookupNetworks([LINE, ...many(250)]);
  assert.equal(asked.flat().length, 200);
  assert.equal(got.get(LINE)?.kind, 'line');
});

test('a denied answer returns the cached part only, and the log holds no key or address', async (t) => {
  const errors: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) =>
    errors.push(args.map(String).join(' '))
  );
  fake.store.set(`visitors:net2:${LINE}`, {
    name: 'excitel',
    kind: 'line',
    asn: null,
    org: null,
  });
  mockProxycheck(t, () => Response.json({ status: 'denied', message: `bad key ${KEY}` }));
  const got = await lookupNetworks([LINE, PHONE]);
  assert.deepEqual([...got.keys()], [LINE]);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^analytics: network lookup failed/);
  for (const secret of [KEY, LINE, PHONE, 'proxycheck.io/v3']) {
    assert.ok(!errors[0].includes(secret), `log line holds ${secret}`);
  }
});

test('a 503 and a thrown fetch log their name or status and return the cached part', async (t) => {
  const errors: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) =>
    errors.push(args.map(String).join(' '))
  );
  mockProxycheck(t, () => new Response('busy', { status: 503 }));
  assert.equal((await lookupNetworks([PHONE])).size, 0);
  t.mock.method(globalThis, 'fetch', async () => {
    throw new TypeError(`fetch failed for ${PHONE}?key=${KEY}`);
  });
  assert.equal((await lookupNetworks([PROXY])).size, 0);
  assert.deepEqual(errors, [
    'analytics: network lookup failed (503)',
    'analytics: network lookup failed (TypeError)',
  ]);
});

test('non-addresses, private, loopback and zoned addresses never leave', async (t) => {
  const { urls, asked } = mockProxycheck(t);
  const hostile = [
    'example.com',
    '10.0.0.1',
    '192.168.1.2',
    '127.0.0.1',
    '169.254.0.1',
    '::1',
    'fe80::1',
    'fc00::1',
    '2606:4700::1%2F..',
    'fe80::1%eth0',
    '1.1.1.1/x',
    '',
  ];
  assert.equal((await lookupNetworks(hostile)).size, 0);
  assert.equal(urls.length, 0);
  assert.equal(fake.keys.length, 0);

  await lookupNetworks(['2606:4700::1', '2606:4700::1%2F..', 'fe80::1%eth0']);
  assert.equal(urls.length, 1);
  assert.deepEqual(asked, [['2606:4700::1']]);
  assert.ok(fake.keys.every((k) => !k.includes('%')));
});

test('documentation, benchmarking, shared, multicast and reserved ranges never leave', async (t) => {
  const { urls } = mockProxycheck(t);
  const reserved = [
    '192.0.2.1',
    '198.51.100.7',
    '203.0.113.255',
    '198.18.0.1',
    '198.19.255.255',
    '224.0.0.251',
    '239.255.255.250',
    '240.0.0.1',
    '255.255.255.255',
    '100.64.0.1',
    '100.127.255.255',
    '2001:db8::1',
    '64:ff9b::808:808',
    '2002:c000:204::1',
    'ff02::1',
  ];
  for (const ip of reserved) assert.equal(isPublicAddress(ip), false, ip);
  assert.equal((await lookupNetworks(reserved)).size, 0);
  assert.equal(urls.length, 0);
  // Just outside each range is public.
  for (const ip of [
    '192.0.3.1',
    '198.20.0.1',
    '100.128.0.1',
    '223.255.255.255',
    '2606:4700::1',
  ]) {
    assert.equal(isPublicAddress(ip), true, ip);
  }
});

test('an odd entry is skipped and the rest are kept', async (t) => {
  mockProxycheck(t, () =>
    Response.json({
      status: 'warning',
      [LINE]: ENTRIES[LINE],
      [PHONE]: { network: 'nope' },
    })
  );
  const got = await lookupNetworks([LINE, PHONE]);
  assert.deepEqual([...got.keys()], [LINE]);
});

test('hostile provider names are capped at 60 characters', async (t) => {
  mockProxycheck(t, () =>
    Response.json({
      status: 'ok',
      [LINE]: entry(`<script>${'x'.repeat(200)}`, 'Business'),
    })
  );
  const name = (await lookupNetworks([LINE])).get(LINE)?.name ?? '';
  assert.equal(name.length, 60);
});

/** proxycheck's `location` object, in its real shape. */
const location = (city: string, region: string) => ({
  continent_name: 'Asia',
  continent_code: 'AS',
  country_name: 'India',
  country_code: 'IN',
  region_name: region,
  region_code: 'XX',
  city_name: city,
  postal_code: '000000',
  latitude: 0,
  longitude: 0,
  timezone: 'Asia/Kolkata',
  currency: { name: 'Rupee', code: 'INR', symbol: '₹' },
});

test('the place proxycheck reports is kept with the network and cached with it', async (t) => {
  const { urls } = mockProxycheck(t, () =>
    Response.json({
      status: 'ok',
      [PHONE]: {
        ...ENTRIES[PHONE],
        location: location('Example City', 'Example Region'),
      },
    })
  );
  const place = {
    city: 'Example City',
    region: 'Example Region',
    regionCode: 'XX',
    country: 'India',
    countryCode: 'IN',
    lat: 0,
    lon: 0,
  };
  assert.deepEqual((await lookupNetworks([PHONE])).get(PHONE)?.place, place);
  assert.deepEqual((await lookupNetworks([PHONE])).get(PHONE)?.place, place);
  assert.equal(urls.length, 1);
});

test('an answer cached under the old key is not read: it holds no point', async (t) => {
  const { asked } = mockProxycheck(t);
  fake.store.set(`visitors:net:${LINE}`, {
    name: 'excitel',
    kind: 'line',
    asn: 'AS64500',
    org: null,
  });
  const got = (await lookupNetworks([LINE])).get(LINE);
  assert.deepEqual(asked, [[LINE]]);
  assert.equal(got?.name, 'excitel');
  assert.deepEqual(fake.sets, [{ key: `visitors:net2:${LINE}`, ex: 2_592_000 }]);
  assert.equal(fake.store.get(`visitors:net:spent:${today()}`), 1);
});

/** proxycheck's answer for LINE with its `location` changed by `over`. */
const placed = (over: Record<string, unknown>) => () =>
  Response.json({
    status: 'ok',
    [LINE]: {
      ...ENTRIES[LINE],
      location: { ...location('Example City', 'Example Region'), ...over },
    },
  });

test('a point out of range or not a number is dropped with its other half', async (t) => {
  for (const over of [{ latitude: 123 }, { latitude: 'x' }, { longitude: -181 }]) {
    t.mock.restoreAll();
    setRedis((fake = new VisitorRedis()));
    mockProxycheck(t, placed(over));
    const place = (await lookupNetworks([LINE])).get(LINE)?.place;
    assert.equal(place?.city, 'Example City', JSON.stringify(over));
    assert.equal(place?.lat, null, JSON.stringify(over));
    assert.equal(place?.lon, null, JSON.stringify(over));
  }
});

test('a hostile region code from proxycheck is capped at 60 characters', async (t) => {
  mockProxycheck(t, placed({ region_code: `<b>${'x'.repeat(200)}` }));
  const place = (await lookupNetworks([LINE])).get(LINE)?.place;
  assert.equal(place?.regionCode?.length, 60);
});

test('a hostile city from proxycheck is capped at 60 characters', async (t) => {
  mockProxycheck(t, () =>
    Response.json({
      status: 'ok',
      [LINE]: {
        ...ENTRIES[LINE],
        location: {
          ...location(`<script>${'x'.repeat(200)}`, 'Example Region'),
          country_name: null,
        },
      },
    })
  );
  const place = (await lookupNetworks([LINE])).get(LINE)?.place;
  assert.equal(place?.city?.length, 60);
  assert.equal(place?.country, null);
  assert.equal(place?.countryCode, 'IN');
});

test('an IPv6 /64 is one network: looked up, cached and counted once', async (t) => {
  const { asked } = mockProxycheck(t);
  const got = await lookupNetworks(['2606:4700:10:20::1', '2606:4700:0010:0020:0:0:0:2']);
  assert.deepEqual(asked, [['2606:4700:10:20::1']]);
  assert.equal(got.get('2606:4700:10:20::1')?.kind, 'line');
  assert.equal(got.get('2606:4700:0010:0020:0:0:0:2')?.kind, 'line');
  assert.deepEqual(fake.sets, [
    { key: 'visitors:net2:2606:4700:10:20::/64', ex: 2_592_000 },
  ]);
  assert.equal(fake.store.get(`visitors:net:spent:${today()}`), 1);

  // A fresh address in the same /64 is a cache hit; the next /64 is its own.
  const again = await lookupNetworks(['2606:4700:10:20:ffff::9', '2606:4700:10:21::1']);
  assert.deepEqual(asked, [['2606:4700:10:20::1'], ['2606:4700:10:21::1']]);
  assert.equal(again.get('2606:4700:10:20:ffff::9')?.kind, 'line');
  assert.equal(fake.store.get(`visitors:net:spent:${today()}`), 2);
});

test('an allowance is asked only for misses, with their number; refused, the cached part stays', async (t) => {
  const { asked } = mockProxycheck(t);
  fake.store.set(`visitors:net2:${LINE}`, {
    name: 'excitel',
    kind: 'line',
    asn: null,
    org: null,
  });
  const asks: number[] = [];
  const refuse = async (n: number) => {
    asks.push(n);
    return false;
  };
  assert.equal(
    (await lookupNetworks([LINE], { allow: refuse })).get(LINE)?.name,
    'excitel'
  );
  assert.deepEqual(asks, []);
  const got = await lookupNetworks([LINE, PHONE, PROXY], { allow: refuse });
  assert.deepEqual(asks, [2]);
  assert.deepEqual([...got.keys()], [LINE]);
  assert.equal(asked.length, 0);
  assert.equal(fake.store.has(`visitors:net:spent:${today()}`), false);

  const granted = await lookupNetworks([PHONE], { allow: async () => true });
  assert.equal(granted.get(PHONE)?.name, 'jio');
});
