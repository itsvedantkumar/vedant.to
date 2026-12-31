// Saving the dashboard's groups on visitors back to PostHog as person
// properties, the server's own page view of each reader with the labels
// stamped at the visit, and each page script's report, through the capture API
// with the public project token. None may ever throw (the page is right
// without them) or log the token.
import { afterEach, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as settle } from 'node:timers/promises';
import { stub } from '@/tests/alias-hook.mjs';
import { setRedis } from '@/tests/fakes/redis';
import { SITE_HOST } from '@/lib/constants';
import type { PersonUpdate } from '@/lib/posthog/capture';

stub('@/lib/redis', '@/tests/fakes/redis');

const SECRET = 'capture-test-secret-at-least-32-chars!!';
process.env.KEYSTATIC_SESSION_SECRET = SECRET;

// Dynamic, not static: the stub has to be in place before capture.ts loads
// @/lib/redis, and static imports are hoisted above it.
const { captureServerPageview, captureVisitorReport, setPersonProperties, underCap } =
  await import('@/lib/posthog/capture');
const { signOwnerMark } = await import('@/lib/auth/session');
const { stampOf } = await import('@/lib/visitors/stamp');

const TOKEN = 'phc_capture_test_token';

afterEach(() => {
  delete process.env.NEXT_PUBLIC_POSTHOG_KEY;
  setRedis(null);
});

type Call = { url: string; init: RequestInit };

function mockFetch(t: TestContext, respond: () => Response | Promise<Response>): Call[] {
  const calls: Call[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    return respond();
  });
  return calls;
}

function captureLog(t: TestContext): string[] {
  const logged: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => {
    logged.push(args.map(String).join(' '));
  });
  return logged;
}

const UPDATES: PersonUpdate[] = [
  { id: 'visitor-one', set: { visitor_kind: 'automated', visitor_why: 'data centre' } },
  { id: 'visitor-two', set: { visitor_mine: 'you' } },
];

test('one batch, one $set per visitor, server-marked and without a location', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  const calls = mockFetch(t, () => Response.json({ status: 'Ok' }));
  assert.equal(await setPersonProperties(UPDATES), true);
  assert.equal(calls.length, 1);
  const { url, init } = calls[0];
  assert.equal(url, 'https://us.i.posthog.com/batch/');
  assert.equal(init.method, 'POST');
  assert.equal(new Headers(init.headers).get('content-type'), 'application/json');
  assert.equal(init.cache, 'no-store');
  assert.ok(init.signal instanceof AbortSignal);
  assert.deepEqual(JSON.parse(String(init.body)), {
    api_key: TOKEN,
    batch: [
      {
        event: '$set',
        properties: {
          distinct_id: 'visitor-one',
          $set: { visitor_kind: 'automated', visitor_why: 'data centre' },
          $geoip_disable: true,
          $lib: 'site-server',
        },
      },
      {
        event: '$set',
        properties: {
          distinct_id: 'visitor-two',
          $set: { visitor_mine: 'you' },
          $geoip_disable: true,
          $lib: 'site-server',
        },
      },
    ],
  });
});

test('gives up after 5 seconds', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  const asked: number[] = [];
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    asked.push(ms);
    return realTimeout(5);
  });
  t.mock.method(globalThis, 'fetch', (_url: string, init: RequestInit) => {
    const { promise, reject } = Promise.withResolvers<Response>();
    init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    return promise;
  });
  const logged = captureLog(t);
  assert.equal(await setPersonProperties(UPDATES), false);
  assert.deepEqual(asked, [5000]);
  assert.deepEqual(logged, ['analytics: labels not saved (TimeoutError)']);
});

test('no token or nothing to save asks nothing', async (t) => {
  const calls = mockFetch(t, () => Response.json({ status: 'Ok' }));
  assert.equal(await setPersonProperties(UPDATES), false);
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  assert.equal(await setPersonProperties([]), false);
  assert.deepEqual(calls, []);
});

test('a refusal returns false and logs the status, never the token', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  mockFetch(t, () => new Response(`bad token ${TOKEN}`, { status: 500 }));
  const logged = captureLog(t);
  assert.equal(await setPersonProperties(UPDATES), false);
  assert.deepEqual(logged, ['analytics: labels not saved (HTTP 500)']);
});

test('a thrown fetch returns false and logs the error name, never the token', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  t.mock.method(globalThis, 'fetch', async () => {
    throw new TypeError(`fetch failed for ${TOKEN}`);
  });
  const logged = captureLog(t);
  assert.equal(await setPersonProperties(UPDATES), false);
  assert.deepEqual(logged, ['analytics: labels not saved (TypeError)']);
  assert.ok(logged.every((line) => !line.includes(TOKEN) && !line.includes('visitor-')));
});

// --- the server's page view -------------------------------------------------------

const VID = '0193f3a4-5b6c-7d8e-9f01-23456789abcd';
const CHROME =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';

/** Every header Vercel adds about the reader, as it sends them. */
const VERCEL = {
  'x-vercel-forwarded-for': '203.0.113.9, 10.0.0.1',
  'x-vercel-ip-city': 'S%C3%A3o%20Paulo',
  'x-vercel-ip-country-region': 'SP',
  'x-vercel-ip-country': 'BR',
  'x-vercel-ip-postal-code': '01000',
  'x-vercel-ip-latitude': '-23.5475',
  'x-vercel-ip-longitude': '-46.6361',
  'x-vercel-ip-timezone': 'America/Sao_Paulo',
  'x-vercel-ja4-digest': 't13d1516h2_8daaf6152771_02713d6af862',
};

function pageview(
  headers: Record<string, string>,
  firstLoad = false,
  more: { ownerMark?: string; did?: '' | 's' | 'c'; scripted?: boolean } = {}
) {
  return captureServerPageview({
    id: VID,
    firstLoad,
    url: 'https://example.test/quotes?x=1',
    headers: new Headers(headers),
    ownerMark: more.ownerMark,
    did: more.did ?? '',
    scripted: more.scripted ?? false,
  });
}

/** The one event a single send carried. */
function sentEvent(calls: Call[]) {
  assert.equal(calls.length, 1);
  const body = JSON.parse(String(calls[0].init.body));
  assert.equal(body.api_key, TOKEN);
  assert.equal(body.batch.length, 1);
  return body.batch[0];
}

test('a page load becomes one server_pageview carrying everything the edge knows', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  const calls = mockFetch(t, () => Response.json({ status: 'Ok' }));
  await pageview(
    {
      ...VERCEL,
      'user-agent': CHROME,
      'accept-language': 'pt-BR,pt;q=0.9,en;q=0.8',
      referer: 'https://news.example.org/item?id=1',
      'sec-fetch-user': '?1',
    },
    true
  );
  const { url, init } = calls[0];
  assert.equal(url, 'https://us.i.posthog.com/batch/');
  assert.equal(init.method, 'POST');
  assert.equal(init.cache, 'no-store');
  assert.ok(init.signal instanceof AbortSignal);
  const edge = {
    edge_city: 'São Paulo',
    edge_region: 'SP',
    edge_country: 'BR',
    edge_postal: '01000',
    edge_lat: '-23.5475',
    edge_lon: '-46.6361',
    edge_tz: 'America/Sao_Paulo',
  };
  assert.deepEqual(sentEvent(calls), {
    event: 'server_pageview',
    properties: {
      distinct_id: VID,
      $current_url: 'https://example.test/quotes?x=1',
      $pathname: '/quotes',
      $host: 'example.test',
      $referrer: 'https://news.example.org/item?id=1',
      $referring_domain: 'news.example.org',
      $ip: '203.0.113.9',
      $raw_user_agent: CHROME,
      $lib: 'site-edge',
      accept_language: 'pt-BR,pt;q=0.9,en;q=0.8',
      sec_fetch_user: true,
      first_load: true,
      did: '',
      scripted: false,
      kind: 'quick look',
      owner: false,
      ...edge,
      tls_ja4: 't13d1516h2_8daaf6152771_02713d6af862',
      $set: {
        ...edge,
        $raw_user_agent: CHROME,
        accept_language: 'pt-BR,pt;q=0.9,en;q=0.8',
        visitor_kind: 'quick look',
        your_wifi: false,
      },
    },
  });
});

test('a page analytics never sees is not named as where a visit came from', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  const from = async (referer: string) => {
    const calls = mockFetch(t, () => Response.json({ status: 'Ok' }));
    await pageview({ 'user-agent': CHROME, referer });
    const { $referrer, $referring_domain } = sentEvent(calls).properties;
    return [$referrer, $referring_domain];
  };
  for (const path of ['/whisper', '/whisper/?a=1', '/keystatic/x', '/dashboard']) {
    assert.deepEqual(await from(`https://example.test${path}`), ['$direct', '$direct']);
    assert.deepEqual(await from(`https://${SITE_HOST}${path}`), ['$direct', '$direct']);
  }
  // A public page of this site, and any page of another one, still count.
  for (const [url, host] of [
    ['https://example.test/blog/x', 'example.test'],
    ['https://news.example.org/api/item', 'news.example.org'],
  ]) {
    assert.deepEqual(await from(url), [url, host]);
  }
});

test('absent edge headers are left out, and a direct visit says so', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  const calls = mockFetch(t, () => Response.json({ status: 'Ok' }));
  await pageview({ 'user-agent': CHROME, 'x-vercel-forwarded-for': '203.0.113.9' });
  assert.deepEqual(sentEvent(calls).properties, {
    distinct_id: VID,
    $current_url: 'https://example.test/quotes?x=1',
    $pathname: '/quotes',
    $host: 'example.test',
    $referrer: '$direct',
    $referring_domain: '$direct',
    $ip: '203.0.113.9',
    $raw_user_agent: CHROME,
    $lib: 'site-edge',
    sec_fetch_user: false,
    first_load: false,
    did: '',
    scripted: false,
    kind: 'quick look',
    owner: false,
    $set: { $raw_user_agent: CHROME, visitor_kind: 'quick look', your_wifi: false },
  });
});

/** A Redis for the cap, the network cache and the owner's addresses. */
function visitRedis(networks: Record<string, unknown>, owners: string[] = []) {
  const store = new Map<string, unknown>(
    Object.entries(networks).map(([ip, network]) => [`visitors:net2:${ip}`, network])
  );
  for (const ip of owners) store.set(`visitors:owner-line:${ip}`, 1);
  return {
    store,
    async incr(key: string) {
      const n = Number(store.get(key) ?? 0) + 1;
      store.set(key, n);
      return n;
    },
    async expire() {
      return 1;
    },
    async mget(...keys: string[]) {
      return keys.map((key) => store.get(key) ?? null);
    },
    async set(key: string, value: unknown) {
      store.set(key, value);
      return 'OK';
    },
  };
}

const LINE = {
  name: 'airtel',
  kind: 'line',
  asn: 'AS9498',
  org: null,
  place: {
    city: 'Delhi',
    region: 'Delhi',
    regionCode: 'DL',
    country: 'India',
    countryCode: 'IN',
    lat: 28.6519,
    lon: 77.2315,
  },
};

test('a page view of a browser without the page script carries its labels', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  setRedis(visitRedis({ '1.1.1.9': LINE }));
  const calls = mockFetch(t, () => Response.json({ status: 'Ok' }));
  await pageview({ 'user-agent': CHROME, 'x-vercel-forwarded-for': '1.1.1.9' }, false, {
    did: 's',
  });
  const { properties } = sentEvent(calls);
  assert.equal(properties.kind, 'reader');
  assert.equal(properties.owner, false);
  assert.equal(properties.did, 's');
  assert.equal(properties.scripted, false);
  assert.deepEqual(properties.$set, {
    $raw_user_agent: CHROME,
    visitor_kind: 'reader',
    your_wifi: false,
    net_ip: '1.1.1.9',
    net_name: 'airtel',
    net_kind: 'line',
    net_asn: 'AS9498',
    net_city: 'Delhi',
    net_region: 'Delhi',
    net_country: 'India',
    net_cc: 'IN',
    net_rc: 'DL',
    net_lat: '28.6519',
    net_lon: '77.2315',
  });
  assert.deepEqual(properties.$unset, ['net_org', 'via_name', 'via_kind', 'real_ip']);
});

test('the owner’s signed mark makes his page view yours', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  const calls = mockFetch(t, () => Response.json({ status: 'Ok' }));
  await pageview({ ...VERCEL, 'user-agent': CHROME }, false, {
    ownerMark: await signOwnerMark(SECRET),
  });
  await pageview({ ...VERCEL, 'user-agent': CHROME }, false, { ownerMark: '1' });
  const kinds = calls.map(({ init }) => {
    const { properties } = JSON.parse(String(init.body)).batch[0];
    return [properties.kind, properties.owner, properties.$set.visitor_kind];
  });
  assert.deepEqual(kinds, [
    ['you', true, 'you'],
    ['quick look', false, 'quick look'],
  ]);
});

test('a page view of a browser whose script reports is not stamped: the report labels it', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  const store = visitRedis({ '1.1.1.9': LINE });
  setRedis(store);
  const calls = mockFetch(t, () => Response.json({ status: 'Ok' }));
  await pageview(
    {
      'user-agent': CHROME,
      'x-vercel-forwarded-for': '1.1.1.9',
      'accept-language': 'hi',
    },
    false,
    { did: 'c', scripted: true, ownerMark: await signOwnerMark(SECRET) }
  );
  const { properties } = sentEvent(calls);
  assert.equal(properties.did, 'c');
  assert.equal(properties.scripted, true);
  for (const key of ['kind', 'owner', '$unset'])
    assert.equal(key in properties, false, key);
  assert.deepEqual(properties.$set, { $raw_user_agent: CHROME, accept_language: 'hi' });
  // No owner address noted, no network read: nothing was stamped.
  assert.equal(store.store.has('visitors:owner-line:1.1.1.9'), false);
});

test('a page view waits at most 5 seconds for its labels, then goes without the network', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  const calls = mockFetch(t, () => Response.json({ status: 'Ok' }));
  const logged = captureLog(t);
  const store = visitRedis({});
  setRedis({ ...store, mget: () => new Promise(() => {}) });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sent = pageview({ 'user-agent': CHROME, 'x-vercel-forwarded-for': '1.1.1.9' });
  for (let i = 0; i < 5; i++) await settle();
  t.mock.timers.tick(5_000);
  await sent;
  const { properties } = sentEvent(calls);
  assert.equal(properties.kind, 'quick look');
  assert.deepEqual(properties.$set, {
    $raw_user_agent: CHROME,
    visitor_kind: 'quick look',
    your_wifi: false,
    net_ip: '1.1.1.9',
  });
  assert.deepEqual(logged, ['analytics: visitor not labelled in full (timeout)']);
});

// --- the page script's report ------------------------------------------------------

async function report(
  headers: Record<string, string>,
  did: '' | 's' | 'c',
  ips: string[] = [],
  ownerMark?: string
) {
  const source = new Headers(headers);
  const stamp = await stampOf({ headers: source, ownerMark, did, realIps: ips });
  return captureVisitorReport({
    id: VID,
    host: 'example.test',
    headers: source,
    did,
    ips,
    stamp,
  });
}

test('a report becomes one visitor_report with the stamp and the addresses it named', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  setRedis(visitRedis({ '1.1.1.9': LINE }));
  const calls = mockFetch(t, () => Response.json({ status: 'Ok' }));
  await report({ 'x-vercel-forwarded-for': '1.1.1.9' }, 'c', ['1.1.1.70', '2001:db8::1']);
  assert.deepEqual(sentEvent(calls), {
    event: 'visitor_report',
    properties: {
      distinct_id: VID,
      $lib: 'site-edge',
      $host: 'example.test',
      $ip: '1.1.1.9',
      did: 'c',
      kind: 'reader',
      owner: false,
      webrtc_ips: '1.1.1.70,2001:db8::1',
      $set: {
        visitor_kind: 'reader',
        your_wifi: false,
        net_ip: '1.1.1.9',
        net_name: 'airtel',
        net_kind: 'line',
        net_asn: 'AS9498',
        net_city: 'Delhi',
        net_region: 'Delhi',
        net_country: 'India',
        net_cc: 'IN',
        net_rc: 'DL',
        net_lat: '28.6519',
        net_lon: '77.2315',
        scripted: true,
      },
      $unset: ['net_org', 'via_name', 'via_kind', 'real_ip'],
    },
  });
});

test('a report without a platform address or addresses of its own says only what it knows', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  const calls = mockFetch(t, () => Response.json({ status: 'Ok' }));
  await report({ 'x-forwarded-for': '198.51.100.7' }, '');
  assert.deepEqual(sentEvent(calls).properties, {
    distinct_id: VID,
    $lib: 'site-edge',
    $host: 'example.test',
    $geoip_disable: true,
    did: '',
    kind: 'quick look',
    owner: false,
    $set: { visitor_kind: 'quick look', your_wifi: false, scripted: true },
  });
});

test('a failed report is logged by status or name, never the token', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  const logged = captureLog(t);
  const refused = t.mock.method(
    globalThis,
    'fetch',
    async () => new Response(`bad ${TOKEN}`, { status: 500 })
  );
  await report(VERCEL, 's');
  refused.mock.restore();
  t.mock.method(globalThis, 'fetch', async () => {
    throw new TypeError(`fetch failed for ${TOKEN}`);
  });
  await report(VERCEL, 's');
  assert.deepEqual(logged, [
    'analytics: visitor report not sent (HTTP 500)',
    'analytics: visitor report not sent (TypeError)',
  ]);
});

test('without the project token no report is sent', async (t) => {
  const calls = mockFetch(t, () => Response.json({ status: 'Ok' }));
  await report(VERCEL, 'c');
  assert.deepEqual(calls, []);
});

test('reports and page views share one address’s hourly cap', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  const store = countingRedis();
  setRedis(store);
  const calls = mockFetch(t, () => Response.json({ status: 'Ok' }));
  for (let i = 0; i < 100; i++) await pageview({ ...VERCEL, 'user-agent': CHROME });
  const admitted: boolean[] = [];
  for (let i = 0; i < 22; i++) admitted.push(await underCap('203.0.113.9'));
  assert.deepEqual(admitted, [...Array<boolean>(20).fill(true), false, false]);
  await pageview({ ...VERCEL, 'user-agent': CHROME });
  assert.equal(calls.length, 100);
});

test('an address over the cap costs no further Redis commands', async () => {
  const store = countingRedis();
  let commands = 0;
  setRedis({
    ...store,
    incr: (key: string) => {
      commands++;
      return store.incr(key);
    },
  });
  for (let i = 0; i < 150; i++) await underCap('203.0.113.88');
  assert.equal(commands, 121);
  assert.equal(await underCap('203.0.113.88'), false);
  assert.equal(await underCap('203.0.113.89'), true);
});

test('an address the client sent is never used', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  const calls = mockFetch(t, () => Response.json({ status: 'Ok' }));
  await pageview({
    'user-agent': CHROME,
    'x-forwarded-for': '198.51.100.77',
    'x-real-ip': '198.51.100.78',
  });
  const body = String(calls[0].init.body);
  assert.doesNotMatch(body, /198\.51\.100/);
  const { properties } = sentEvent(calls);
  assert.equal('$ip' in properties, false);
  // Without the reader's address PostHog would place them at the server.
  assert.equal(properties.$geoip_disable, true);
});

test('bots, scripts, scanners and a missing user agent send nothing', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  const calls = mockFetch(t, () => Response.json({ status: 'Ok' }));
  for (const ua of [
    '',
    'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/143.0.0.0 Safari/537.36',
    'curl/8.7.1',
    'python-requests/2.32',
    'facebookexternalhit/1.1',
    'WhatsApp/2.23',
    // MDN Observatory, Lighthouse and uptime monitors load the page like a browser.
    'Mozilla/5.0 (X11; Linux x86_64; rv:129.0) Gecko/20100101 Firefox/129.0 Observatory/129.0',
    'Mozilla/5.0 (Linux; Android 11; moto g power (2022)) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 Chrome-Lighthouse',
    'Mozilla/5.0 (compatible; UptimeRobot/2.0; http://www.uptimerobot.com/)',
  ]) {
    await pageview({ ...VERCEL, 'user-agent': ua });
  }
  await pageview({ ...VERCEL });
  assert.deepEqual(calls, []);
});

test('without the project token nothing is sent', async (t) => {
  const calls = mockFetch(t, () => Response.json({ status: 'Ok' }));
  await pageview({ ...VERCEL, 'user-agent': CHROME });
  assert.deepEqual(calls, []);
});

test('gives up after 2 seconds, logging the error name and nothing else', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  const asked: number[] = [];
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    asked.push(ms);
    return realTimeout(5);
  });
  t.mock.method(globalThis, 'fetch', (_url: string, init: RequestInit) => {
    const { promise, reject } = Promise.withResolvers<Response>();
    init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    return promise;
  });
  const logged = captureLog(t);
  await pageview({ ...VERCEL, 'user-agent': CHROME });
  assert.deepEqual(asked, [2000]);
  assert.deepEqual(logged, ['analytics: server page view not sent (TimeoutError)']);
});

test('a refusal or a thrown fetch is logged by status or name, never the token or address', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  const logged = captureLog(t);
  const refused = t.mock.method(
    globalThis,
    'fetch',
    async () => new Response(`bad ${TOKEN}`, { status: 500 })
  );
  await pageview({ ...VERCEL, 'user-agent': CHROME });
  refused.mock.restore();
  t.mock.method(globalThis, 'fetch', async () => {
    throw new TypeError(`fetch failed for ${TOKEN} from 203.0.113.9`);
  });
  await pageview({ ...VERCEL, 'user-agent': CHROME });
  assert.deepEqual(logged, [
    'analytics: server page view not sent (HTTP 500)',
    'analytics: server page view not sent (TypeError)',
  ]);
});

/** A Redis that counts like INCR and records every key and expiry it was asked for. */
function countingRedis() {
  const counts = new Map<string, number>();
  const expiries: [string, number][] = [];
  return {
    counts,
    expiries,
    async incr(key: string) {
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      return n;
    },
    async expire(key: string, seconds: number) {
      expiries.push([key, seconds]);
      return 1;
    },
  };
}

test('one address sends at most 120 page views an hour', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  const store = countingRedis();
  setRedis(store);
  const calls = mockFetch(t, () => Response.json({ status: 'Ok' }));
  for (let i = 0; i < 122; i++) await pageview({ ...VERCEL, 'user-agent': CHROME });
  assert.equal(calls.length, 120);
  const hour = new Date().toISOString().slice(0, 13);
  assert.deepEqual([...store.counts.keys()], [`visitors:spv:203.0.113.9:${hour}`]);
  // The window is fixed: its expiry is set once, when the hour's count starts.
  assert.deepEqual(store.expiries, [[`visitors:spv:203.0.113.9:${hour}`, 3600]]);
  // Another address has its own count.
  await pageview({
    ...VERCEL,
    'x-vercel-forwarded-for': '203.0.113.10',
    'user-agent': CHROME,
  });
  assert.equal(calls.length, 121);
});

test('an IPv6 sender is counted by its /64, which one connection usually owns whole', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  const store = countingRedis();
  setRedis(store);
  const calls = mockFetch(t, () => Response.json({ status: 'Ok' }));
  // Every address a sender can pick inside its /64, however it is written.
  const inside = [
    '2001:db8:aa:bb::1',
    '2001:db8:aa:bb:ffff:ffff:ffff:ffff',
    '2001:0DB8:00aa:00bb:1:2:3:4',
    '2001:db8:aa:bb:0:0:0:9',
  ];
  for (let i = 0; i < 122; i++) {
    await pageview({
      ...VERCEL,
      'x-vercel-forwarded-for': inside[i % inside.length],
      'user-agent': CHROME,
    });
  }
  assert.equal(calls.length, 120);
  const hour = new Date().toISOString().slice(0, 13);
  assert.deepEqual(
    [...store.counts.keys()],
    [`visitors:spv:2001:db8:aa:bb::/64:${hour}`]
  );
  // The next /64 has its own count, and so does `::`-compressed `2001:db8::`.
  for (const ip of ['2001:db8:aa:bc::1', '2001:db8::1', '::ffff:203.0.113.9']) {
    await pageview({ ...VERCEL, 'x-vercel-forwarded-for': ip, 'user-agent': CHROME });
  }
  assert.equal(calls.length, 123);
  assert.deepEqual([...store.counts.keys()].slice(1), [
    `visitors:spv:2001:db8:aa:bc::/64:${hour}`,
    `visitors:spv:2001:db8:0:0::/64:${hour}`,
    `visitors:spv:203.0.113.9:${hour}`,
  ]);
  // The event itself still carries the full address.
  assert.equal(
    JSON.parse(String(calls[0].init.body)).batch[0].properties.$ip,
    '2001:db8:aa:bb::1'
  );
});

test('a failing or slow Redis does not stop the page view', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  const calls = mockFetch(t, () => Response.json({ status: 'Ok' }));
  const logged = captureLog(t);
  setRedis({
    incr: async () => {
      throw new Error('redis down 203.0.113.9');
    },
  });
  await pageview({ ...VERCEL, 'user-agent': CHROME });
  setRedis({ incr: () => new Promise(() => {}) });
  const started = Date.now();
  await pageview({ ...VERCEL, 'user-agent': CHROME });
  const waited = Date.now() - started;
  assert.ok(waited >= 900 && waited < 1900, `waited ${waited} ms`);
  assert.equal(calls.length, 2);
  assert.deepEqual(logged, [
    'analytics: server page view cap not checked (Error)',
    'analytics: server page view cap not checked (timeout)',
  ]);
});
