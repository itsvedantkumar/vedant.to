// Covers app/api/seen/route.ts: the page script's report of what a reader did
// (a click, staying) and the WebRTC addresses it found. It is public, so each
// way of abusing it is tried here and must write nothing: a report from
// another site, without a visitor id, from a bot, too long, naming fields the
// schema does not know (an id above all: a report labels only its own cookie's
// visitor), or past the hourly cap. A good one sends one `visitor_report` with
// the labels stamped from it and raises the `vd` cookie, never lowers it.
import { afterEach, beforeEach, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import { stub } from '@/tests/alias-hook.mjs';
import { afterTasks } from '@/tests/fakes/next-server';
import { setRedis } from '@/tests/fakes/redis';
import { VisitorRedis } from '@/tests/helpers/fake-visitor-redis';
import type { Network } from '@/lib/visitors/network';

stub('next/server', '@/tests/fakes/next-server');
stub('@/lib/redis', '@/tests/fakes/redis');

const SECRET = 'seen-route-test-secret-at-least-32-chars';
process.env.KEYSTATIC_SESSION_SECRET = SECRET;

// Dynamic, not static: the stub has to be in place before the route and its
// imports load @/lib/redis, and static imports are hoisted above it.
const { POST } = await import('@/app/api/seen/route');
const { NextRequest } = await import('next/server');
const { signOwnerMark, signSession } = await import('@/lib/auth/session');
const { LABEL_WAIT_MS } = await import('@/lib/visitors/stamp');
const { ADMIN_HOST, DIARY_HOST, SITE_HOST } = await import('@/lib/constants');

const TOKEN = 'phc_seen_route_test_token';
const VID = '0193f3a4-5b6c-7d8e-9f01-23456789abcd';
const IP = '1.1.1.9';
const CHROME =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';

/** VisitorRedis with the INCR the hourly cap and the daily lookup count use. */
class RouteRedis extends VisitorRedis {
  async incr(key: string): Promise<number> {
    return this.incrby(key, 1);
  }
}

let redis: RouteRedis;

const HOME: Network = { name: 'act fibernet', kind: 'line', asn: 'AS24309', org: null };
const VPN: Network = { name: 'mullvad', kind: 'vpn', asn: 'AS39351', org: null };

beforeEach(() => {
  redis = new RouteRedis();
  redis.store.set(`visitors:net2:${IP}`, HOME);
  setRedis(redis);
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  process.env.VERCEL_ENV = 'production';
});

afterEach(() => {
  setRedis(null);
  delete process.env.NEXT_PUBLIC_POSTHOG_KEY;
  delete process.env.VERCEL_ENV;
  delete process.env.NEXT_PUBLIC_ANALYTICS_CONSENT;
});

type Sent = { event: string; properties: Record<string, unknown> };

/** Every event sent to PostHog; proxycheck is never reached (networks come from the cache). */
function capturing(t: TestContext): Sent[] {
  const sent: Sent[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(String(url), 'https://us.i.posthog.com/batch/');
    sent.push(...JSON.parse(String(init.body)).batch);
    return Response.json({ status: 'Ok' });
  });
  return sent;
}

/** A report as the page script sends it from the site, with `over` changing any header. */
function report(
  body: unknown,
  over: Record<string, string | null> = {},
  host: string = SITE_HOST
) {
  const headers: Record<string, string> = {
    host,
    'content-type': 'application/json',
    'sec-fetch-site': 'same-origin',
    'user-agent': CHROME,
    cookie: `vid=${VID}`,
    'x-vercel-forwarded-for': IP,
  };
  for (const [name, value] of Object.entries(over)) {
    if (value === null) delete headers[name];
    else headers[name] = value;
  }
  return POST(
    new NextRequest(`https://${host}/api/seen`, {
      method: 'POST',
      headers,
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
  );
}

const didCookie = (res: Response) =>
  res.headers.getSetCookie().find((c) => c.startsWith('vd='));

/** Asserts `res` is the quiet answer that writes nothing. */
function assertQuiet(res: Response, label: string): void {
  assert.equal(res.status, 204, label);
  assert.equal(res.headers.get('cache-control'), 'no-store', label);
  assert.deepEqual(res.headers.getSetCookie(), [], label);
}

test('a click is reported: one visitor_report, the reader labelled, vd raised to c', async (t) => {
  const sent = capturing(t);
  const res = await report({ did: 'c' });
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(
    didCookie(res),
    `vd=c; Domain=${SITE_HOST}; Path=/; Max-Age=34560000; SameSite=Lax; Secure; HttpOnly`
  );
  assert.equal(sent.length, 1);
  const [{ event, properties }] = sent;
  assert.equal(event, 'visitor_report');
  assert.equal(properties.distinct_id, VID);
  assert.equal(properties.$host, SITE_HOST);
  assert.equal(properties.$ip, IP);
  assert.equal(properties.did, 'c');
  assert.equal(properties.kind, 'reader');
  assert.equal(properties.owner, false);
  assert.deepEqual(properties.$set, {
    visitor_kind: 'reader',
    your_wifi: false,
    net_ip: IP,
    net_name: 'act fibernet',
    net_kind: 'line',
    net_asn: 'AS24309',
    scripted: true,
  });
});

test('vd climbs 0 → s → c and never comes down', async (t) => {
  const sent = capturing(t);
  const steps: [string | null, unknown, string][] = [
    // [vd sent, body, vd set]
    [null, {}, '0'],
    ['0', { did: 's' }, 's'],
    ['s', {}, 's'],
    ['s', { did: 'c' }, 'c'],
    ['c', { did: 's' }, 'c'],
    ['c', {}, 'c'],
    ['junk', {}, '0'],
  ];
  for (const [vd, body, after] of steps) {
    const cookie = vd === null ? `vid=${VID}` : `vid=${VID}; vd=${vd}`;
    const res = await report(body, { cookie });
    assert.equal(
      didCookie(res)?.split(';')[0],
      `vd=${after}`,
      `${vd} + ${JSON.stringify(body)}`
    );
  }
  assert.deepEqual(
    sent.map((e) => e.properties.did),
    ['', 's', 's', 'c', 'c', 'c', '']
  );
});

test('a browser the proxy saw come back has stayed, whatever its report says', async (t) => {
  const sent = capturing(t);
  const steps: [string, unknown, string][] = [
    // [cookie, body, vd set]
    [`vid=${VID}; vr=1`, {}, 's'],
    [`vid=${VID}; vr=1; vd=0`, {}, 's'],
    [`vid=${VID}; vr=1; vd=s`, { did: 'c' }, 'c'],
    [`vid=${VID}; vr=x`, {}, '0'],
  ];
  for (const [cookie, body, after] of steps) {
    const res = await report(body, { cookie });
    assert.equal(didCookie(res)?.split(';')[0], `vd=${after}`, cookie);
  }
  assert.deepEqual(
    sent.map((e) => [e.properties.did, e.properties.kind]),
    [
      ['s', 'reader'],
      ['s', 'reader'],
      ['c', 'reader'],
      ['', 'quick look'],
    ]
  );
});

test('consent on: a reader who just agreed has no vid yet and is heard under PostHog’s id', async (t) => {
  const sent = capturing(t);
  process.env.NEXT_PUBLIC_ANALYTICS_CONSENT = 'eu';
  const adopted = '0193f3a4-5b6c-7d8e-9f01-000000000001';
  const ph = `ph_${TOKEN}_posthog=${encodeURIComponent(JSON.stringify({ distinct_id: adopted }))}`;
  const res = await report(
    { did: 's' },
    { 'x-vercel-ip-country': 'DE', cookie: `consent=yes; ${ph}` }
  );
  assert.match(didCookie(res) ?? '', /^vd=s;/);
  // The server's id still wins when both are there.
  await report(
    {},
    { 'x-vercel-ip-country': 'DE', cookie: `consent=yes; vid=${VID}; ${ph}` }
  );
  assert.deepEqual(
    sent.map((e) => e.properties.distinct_id),
    [adopted, VID]
  );
});

test('a report from another site, or not as JSON, writes nothing', async (t) => {
  const sent = capturing(t);
  const cases: [string, Record<string, string | null>][] = [
    ['cross-site', { 'sec-fetch-site': 'cross-site' }],
    ['another subdomain', { 'sec-fetch-site': 'same-site' }],
    ['typed in', { 'sec-fetch-site': 'none' }],
    [
      'no fetch metadata, foreign origin',
      { 'sec-fetch-site': null, origin: 'https://evil.example' },
    ],
    ['no fetch metadata, no origin', { 'sec-fetch-site': null }],
    ['form post', { 'content-type': 'text/plain' }],
    ['no content type', { 'content-type': null }],
  ];
  for (const [label, over] of cases) assertQuiet(await report({ did: 'c' }, over), label);
  assert.deepEqual(sent, []);
});

test('an older browser without fetch metadata is heard from its own origin', async (t) => {
  const sent = capturing(t);
  const res = await report(
    { did: 's' },
    { 'sec-fetch-site': null, origin: `https://${SITE_HOST}` }
  );
  assert.match(didCookie(res) ?? '', /^vd=s;/);
  assert.equal(sent.length, 1);
});

test('a report without a visitor id, or from a bot, writes nothing', async (t) => {
  const sent = capturing(t);
  const cases: [string, Record<string, string | null>][] = [
    ['no cookie', { cookie: null }],
    ['no vid', { cookie: 'vd=c' }],
    ['malformed vid', { cookie: `vid=${VID.toUpperCase()}` }],
    [
      'a PostHog id that is no visitor id',
      {
        cookie: `ph_${TOKEN}_posthog=${encodeURIComponent(JSON.stringify({ distinct_id: 'someone@example.com' }))}`,
      },
    ],
    ['no user agent', { 'user-agent': null }],
    ['a crawler', { 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1)' }],
    ['a script', { 'user-agent': 'python-requests/2.32' }],
  ];
  for (const [label, over] of cases) assertQuiet(await report({ did: 'c' }, over), label);
  assert.deepEqual(sent, []);
});

test('where analytics never runs, a report writes nothing', async (t) => {
  const sent = capturing(t);
  assertQuiet(await report({ did: 'c' }, {}, DIARY_HOST), 'diary host');
  assertQuiet(await report({ did: 'c' }, {}, ADMIN_HOST), 'admin host');
  process.env.VERCEL_ENV = 'preview';
  assertQuiet(await report({ did: 'c' }), 'preview');
  process.env.VERCEL_ENV = 'production';
  delete process.env.NEXT_PUBLIC_POSTHOG_KEY;
  assertQuiet(await report({ did: 'c' }), 'no project token');
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  process.env.NEXT_PUBLIC_ANALYTICS_CONSENT = 'eu';
  assertQuiet(
    await report({ did: 'c' }, { 'x-vercel-ip-country': 'DE' }),
    'not yet asked'
  );
  assertQuiet(
    await report({ did: 'c' }, { cookie: `vid=${VID}; consent=no` }),
    'said no'
  );
  assert.deepEqual(sent, []);
});

test('a body that is too long, not JSON, or names what the schema does not know is refused', async (t) => {
  const sent = capturing(t);
  const tooLong = JSON.stringify({ did: 'c' }).padEnd(513, ' ');
  assert.equal(Buffer.byteLength(tooLong), 513);
  const cases: [string, unknown][] = [
    ['513 bytes', tooLong],
    ['not JSON', '{did: c'],
    ['an id of its choosing', { did: 'c', id: VID }],
    ['a distinct id', { distinct_id: '0193f3a4-5b6c-7d8e-9f01-000000000000' }],
    ['a fifth address', { ips: ['1.1.1.1', '1.1.1.2', '1.1.1.3', '1.1.1.4', '1.1.1.5'] }],
    ['an address too long', { ips: ['1'.repeat(46)] }],
    ['an unknown level', { did: 'x' }],
    ['a level by another name', { did: '0' }],
    ['an array', [{ did: 'c' }]],
  ];
  for (const [label, body] of cases) {
    const res = await report(body);
    assert.equal(res.status, 400, label);
    assert.deepEqual(await res.json(), { error: 'bad report' }, label);
    assert.equal(didCookie(res), undefined, label);
  }
  assert.deepEqual(sent, []);
});

test('a body of exactly 512 bytes is heard', async (t) => {
  const sent = capturing(t);
  const body = JSON.stringify({ did: 's' }).padEnd(512, ' ');
  const res = await report(body);
  assert.equal(res.status, 204);
  assert.equal(sent.length, 1);
});

test('the 121st request of an address in an hour writes nothing', async (t) => {
  const sent = capturing(t);
  const hour = new Date().toISOString().slice(0, 13);
  // Page views and reports share the count.
  redis.store.set(`visitors:spv:${IP}:${hour}`, 119);
  assert.equal((await report({ did: 's' })).status, 204);
  assertQuiet(await report({ did: 'c' }), '121st');
  assert.equal(sent.length, 1);
});

test('only a signed owner mark makes a report yours', async (t) => {
  const sent = capturing(t);
  const marks = [
    await signOwnerMark(SECRET),
    '1',
    await signSession({ m: 'passkey', cid: 'abc' }, SECRET),
  ];
  for (const own of marks) await report({}, { cookie: `vid=${VID}; own=${own}` });
  assert.deepEqual(
    sent.map((e) => e.properties.kind),
    ['you', 'quick look', 'quick look']
  );
});

test('behind a VPN, a WebRTC address it names decides the network', async (t) => {
  const sent = capturing(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  redis.store.set(`visitors:net2:${IP}`, VPN);
  redis.store.set('visitors:net2:1.1.1.70', HOME);
  const answer = report({ did: 's', ips: ['192.168.1.2', '1.1.1.70'] });
  await turns();
  const [{ properties }] = sent;
  assert.equal(properties.webrtc_ips, '192.168.1.2,1.1.1.70');
  assert.deepEqual(properties.$set, {
    visitor_kind: 'reader',
    your_wifi: false,
    net_ip: IP,
    net_name: 'act fibernet',
    net_kind: 'line',
    net_asn: 'AS24309',
    via_name: 'mullvad',
    via_kind: 'vpn',
    real_ip: '1.1.1.70',
    scripted: true,
  });
  t.mock.timers.tick(LABEL_WAIT_MS);
  assert.match(didCookie(await answer) ?? '', /^vd=s;/);
});

/** Lets every promise already able to settle do so; no timer runs. */
async function turns(): Promise<void> {
  for (let i = 0; i < 50; i++) await turn();
}

test('the answer to claimed addresses takes the same time whatever is known of them', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(console, 'error', () => {});
  // PostHog answers at once; the address lookup never does.
  t.mock.method(globalThis, 'fetch', (url: string) =>
    String(url).includes('posthog')
      ? Promise.resolve(Response.json({ status: 'Ok' }))
      : new Promise(() => {})
  );
  redis.store.set(`visitors:net2:${IP}`, VPN);
  redis.store.set('visitors:net2:1.1.1.70', HOME);
  for (const [name, address] of [
    ['known', '1.1.1.70'],
    ['unknown', '1.1.1.71'],
  ]) {
    afterTasks.length = 0;
    let answered = false;
    const answer = report({ ips: [address] }).then((res) => {
      answered = true;
      return res;
    });
    await turns();
    assert.equal(answered, false, `${name}: answered early`);
    t.mock.timers.tick(LABEL_WAIT_MS - 1);
    await turns();
    assert.equal(answered, false, `${name}: answered before the fixed time`);
    t.mock.timers.tick(1);
    await turns();
    assert.equal(answered, true, `${name}: answered late`);
    assert.equal((await answer).status, 204);
    // The platform keeps the function alive for the write, answered or not.
    assert.equal(afterTasks.length, 1, name);
  }
});

test('a report that costs no lookup of a claim is answered once it is written', async (t) => {
  const sent = capturing(t);
  // A home line: its claims are never looked up. The platform's own address is no claim.
  await report({ ips: ['1.1.1.70'] });
  redis.store.set(`visitors:net2:${IP}`, VPN);
  await report({ ips: [IP] });
  assert.equal(sent.length, 2);
});
