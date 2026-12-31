// Covers lib/visitors/stamp.ts: the labels the server writes on a visitor's
// PostHog person at each visit. The owner is only ever a browser with a mark
// this server signed; the network is the one the reader is really on (a
// WebRTC address behind a VPN or data centre, looked up at most twice a report,
// and only when not cached, 6 times a day per sender and 100 in all); and a
// slow or broken Redis or lookup costs the network labels, never the visit.
import { afterEach, beforeEach, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { stub } from '@/tests/alias-hook.mjs';
import { setRedis } from '@/tests/fakes/redis';
import { VisitorRedis } from '@/tests/helpers/fake-visitor-redis';
import type { Network } from '@/lib/visitors/network';

stub('@/lib/redis', '@/tests/fakes/redis');

const SECRET = 'stamp-test-secret-at-least-32-chars!!!';
process.env.KEYSTATIC_SESSION_SECRET = SECRET;

// Dynamic, not static: the stub has to be in place before stamp.ts loads
// @/lib/redis, and static imports are hoisted above it.
const { LABEL_WAIT_MS, stampOf } = await import('@/lib/visitors/stamp');
const { signOwnerMark, signSession } = await import('@/lib/auth/session');

/** VisitorRedis with the INCR the daily lookup count uses. */
class StampRedis extends VisitorRedis {
  async incr(key: string): Promise<number> {
    return this.incrby(key, 1);
  }
}

let redis: StampRedis;

beforeEach(() => {
  redis = new StampRedis();
  setRedis(redis);
});

afterEach(() => setRedis(null));

const DAY = () => new Date().toISOString().slice(0, 10);

const HOME: Network = {
  name: 'act fibernet',
  kind: 'line',
  asn: 'AS24309',
  org: 'atria',
  place: {
    city: 'Bengaluru',
    region: 'Karnataka',
    regionCode: 'KA',
    country: 'India',
    countryCode: 'IN',
    lat: 12.9716,
    lon: 77.5946,
  },
};
const PHONE: Network = { name: 'jio', kind: 'mobile', asn: null, org: null };
const VPN: Network = {
  name: 'mullvad',
  kind: 'vpn',
  asn: 'AS39351',
  org: null,
  place: {
    city: 'Frankfurt',
    region: null,
    regionCode: null,
    country: 'Germany',
    countryCode: 'DE',
    lat: null,
    lon: null,
  },
};
const CLOUD: Network = {
  name: 'hetzner',
  kind: 'data-centre',
  asn: 'AS24940',
  org: null,
};

/** Puts `network` in the network cache for `ip`, as an earlier lookup would have. */
function known(ip: string, network: Network): void {
  redis.store.set(`visitors:net2:${ip}`, network);
}

/** Request headers from the platform for a visitor at `ip`. */
const from = (ip?: string) => new Headers(ip ? { 'x-vercel-forwarded-for': ip } : {});

/** No lookup may leave the test: proxycheck answers nothing it was asked. */
function noLookups(t: TestContext): string[] {
  const asked: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    asked.push(new URLSearchParams(String(init.body)).get('ips') ?? String(url));
    return Response.json({ status: 'ok' });
  });
  return asked;
}

function logs(t: TestContext): string[] {
  const logged: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => {
    logged.push(args.map(String).join(' '));
  });
  return logged;
}

test('a reader on a home line: kind, network and place written, no via', async (t) => {
  noLookups(t);
  known('1.1.1.10', HOME);
  const stamp = await stampOf({
    headers: from('1.1.1.10'),
    ownerMark: undefined,
    did: 's',
    realIps: [],
  });
  assert.equal(stamp.kind, 'reader');
  assert.equal(stamp.owner, false);
  assert.deepEqual(stamp.set, {
    visitor_kind: 'reader',
    your_wifi: false,
    net_ip: '1.1.1.10',
    net_name: 'act fibernet',
    net_kind: 'line',
    net_asn: 'AS24309',
    net_org: 'atria',
    net_city: 'Bengaluru',
    net_region: 'Karnataka',
    net_country: 'India',
    net_cc: 'IN',
    net_rc: 'KA',
    net_lat: '12.9716',
    net_lon: '77.5946',
  });
  assert.deepEqual(stamp.unset, ['via_name', 'via_kind', 'real_ip']);
});

test('one page and nothing else is a quick look; what a network lacks is unset', async (t) => {
  noLookups(t);
  known('1.1.1.11', PHONE);
  const stamp = await stampOf({
    headers: from('1.1.1.11'),
    ownerMark: undefined,
    did: '',
    realIps: [],
  });
  assert.equal(stamp.kind, 'quick look');
  assert.deepEqual(stamp.set, {
    visitor_kind: 'quick look',
    your_wifi: false,
    net_ip: '1.1.1.11',
    net_name: 'jio',
    net_kind: 'mobile',
    net_asn: '',
  });
  assert.deepEqual(stamp.unset, [
    'net_org',
    'net_city',
    'net_region',
    'net_country',
    'net_cc',
    'net_rc',
    'net_lat',
    'net_lon',
    'via_name',
    'via_kind',
    'real_ip',
  ]);
});

test('a data centre is automated until it clicks', async (t) => {
  noLookups(t);
  known('1.1.1.12', CLOUD);
  const kinds: string[] = [];
  for (const did of ['', 's', 'c'] as const) {
    kinds.push(
      (
        await stampOf({
          headers: from('1.1.1.12'),
          ownerMark: undefined,
          did,
          realIps: [],
        })
      ).kind
    );
  }
  assert.deepEqual(kinds, ['automated', 'automated', 'reader']);
});

test('a signed owner mark is you, and its address is noted as his for 7 days', async (t) => {
  noLookups(t);
  known('1.1.1.13', HOME);
  const stamp = await stampOf({
    headers: from('1.1.1.13'),
    ownerMark: await signOwnerMark(SECRET),
    did: '',
    realIps: [],
  });
  assert.equal(stamp.kind, 'you');
  assert.equal(stamp.owner, true);
  assert.equal(stamp.set.visitor_kind, 'you');
  assert.equal(stamp.set.your_wifi, false);
  assert.deepEqual(redis.sets, [{ key: 'visitors:owner-line:1.1.1.13', ex: 7 * 86_400 }]);
  // Noted, never read back: his own browser is never `your wifi`.
  assert.deepEqual(
    redis.keys.filter((k) => k.startsWith('visitors:owner-line:')),
    ['visitors:owner-line:1.1.1.13']
  );
});

test('made-up, session and expired marks are not you and note no address', async (t) => {
  noLookups(t);
  known('1.1.1.14', HOME);
  const expired = await (async () => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() - 401 * 86_400_000 });
    const mark = await signOwnerMark(SECRET);
    t.mock.timers.reset();
    return mark;
  })();
  for (const ownerMark of [
    '1',
    await signSession({ m: 'passkey', cid: 'abc' }, SECRET),
    expired,
    await signOwnerMark('another-secret-entirely-at-least-32-chars'),
  ]) {
    const stamp = await stampOf({
      headers: from('1.1.1.14'),
      ownerMark,
      did: 's',
      realIps: [],
    });
    assert.equal(stamp.kind, 'reader', ownerMark);
    assert.equal(stamp.owner, false);
  }
  assert.deepEqual(redis.sets, []);
});

test('another browser on his address is your wifi, only on a home or office line', async (t) => {
  noLookups(t);
  known('1.1.1.15', HOME);
  known('1.1.1.16', VPN);
  redis.store.set('visitors:owner-line:1.1.1.15', 1);
  redis.store.set('visitors:owner-line:1.1.1.16', 1);
  const at = (ip: string) =>
    stampOf({ headers: from(ip), ownerMark: undefined, did: 's', realIps: [] });
  const home = await at('1.1.1.15');
  assert.equal(home.kind, 'reader');
  assert.equal(home.set.your_wifi, true);
  assert.equal((await at('1.1.1.16')).set.your_wifi, false);
  known('1.1.1.17', HOME);
  assert.equal((await at('1.1.1.17')).set.your_wifi, false);
});

test('a visitor not on a home or office line costs no read of his addresses', async (t) => {
  noLookups(t);
  known('1.1.1.18', PHONE);
  known('1.1.1.19', CLOUD);
  known('1.1.1.26', VPN);
  for (const ip of ['1.1.1.18', '1.1.1.19', '1.1.1.26']) {
    redis.store.set(`visitors:owner-line:${ip}`, 1);
    const stamp = await stampOf({
      headers: from(ip),
      ownerMark: undefined,
      did: 's',
      realIps: [],
    });
    assert.equal(stamp.set.your_wifi, false);
  }
  assert.deepEqual(
    redis.keys.filter((k) => k.startsWith('visitors:owner-line:')),
    []
  );
});

test('behind a VPN, the first real-looking WebRTC address decides the network', async (t) => {
  noLookups(t);
  known('1.1.1.20', VPN);
  known('1.1.1.21', CLOUD);
  known('1.1.1.22', HOME);
  known('1.1.1.23', PHONE);
  const stamp = await stampOf({
    headers: from('1.1.1.20'),
    ownerMark: undefined,
    did: '',
    // A private address and the VPN's own are skipped; two at most are looked up.
    realIps: ['192.168.1.4', '1.1.1.20', '1.1.1.21', '1.1.1.22', '1.1.1.23'],
  });
  assert.equal(stamp.kind, 'quick look');
  assert.deepEqual(stamp.set, {
    visitor_kind: 'quick look',
    your_wifi: false,
    net_ip: '1.1.1.20',
    net_name: 'act fibernet',
    net_kind: 'line',
    net_asn: 'AS24309',
    net_org: 'atria',
    net_city: 'Bengaluru',
    net_region: 'Karnataka',
    net_country: 'India',
    net_cc: 'IN',
    net_rc: 'KA',
    net_lat: '12.9716',
    net_lon: '77.5946',
    via_name: 'mullvad',
    via_kind: 'vpn',
    real_ip: '1.1.1.22',
  });
  assert.deepEqual(stamp.unset, []);
  assert.equal(redis.keys.includes('visitors:net2:1.1.1.23'), false);
  // Every claimed address was cached: no budget spent.
  assert.deepEqual(
    redis.keys.filter((k) => k.startsWith('visitors:net:real')),
    []
  );
});

test('claimed lookups spend the budgets, counted by address, only on cache misses', async (t) => {
  const asked = noLookups(t);
  known('1.1.1.60', VPN);
  const report = (realIps: string[]) =>
    stampOf({ headers: from('1.1.1.60'), ownerMark: undefined, did: '', realIps });
  await report(['1.1.1.61', '1.1.1.62']);
  assert.deepEqual(asked, ['1.1.1.61,1.1.1.62']);
  assert.equal(redis.store.get(`visitors:net:real:${DAY()}`), 2);
  assert.equal(redis.store.get(`visitors:net:real-by:1.1.1.60:${DAY()}`), 2);
  assert.deepEqual(
    redis.expires.filter((e) => e.key.includes(':real')),
    [
      { key: `visitors:net:real-by:1.1.1.60:${DAY()}`, seconds: 2 * 86_400 },
      { key: `visitors:net:real:${DAY()}`, seconds: 2 * 86_400 },
    ]
  );

  // The same claim, now cached, resolves again and again for nothing.
  known('1.1.1.61', HOME);
  for (let i = 0; i < 5; i++) {
    assert.equal((await report(['1.1.1.61'])).set.real_ip, '1.1.1.61');
  }
  assert.equal(asked.length, 1);
  assert.equal(redis.store.get(`visitors:net:real:${DAY()}`), 2);
  assert.equal(redis.store.get(`visitors:net:real-by:1.1.1.60:${DAY()}`), 2);
});

test('a sender past its 6 a day gets no new lookups, but its cached answers still resolve', async (t) => {
  const asked = noLookups(t);
  known('1.1.1.63', VPN);
  known('1.1.1.64', HOME);
  const report = (realIps: string[]) =>
    stampOf({ headers: from('1.1.1.63'), ownerMark: undefined, did: '', realIps });
  // Fresh addresses that come back with nothing: each report spends two.
  for (let i = 0; i < 4; i++) await report([`1.1.2.${2 * i + 1}`, `1.1.2.${2 * i + 2}`]);
  assert.deepEqual(asked, ['1.1.2.1,1.1.2.2', '1.1.2.3,1.1.2.4', '1.1.2.5,1.1.2.6']);
  assert.equal(redis.store.get(`visitors:net:real:${DAY()}`), 6);

  const stamp = await report(['1.1.1.64', '1.1.2.9']);
  assert.equal(stamp.set.real_ip, '1.1.1.64');
  assert.equal(stamp.set.net_kind, 'line');
  assert.equal(asked.length, 3);

  // Another sender has its own allowance.
  known('1.1.1.65', VPN);
  await stampOf({
    headers: from('1.1.1.65'),
    ownerMark: undefined,
    did: '',
    realIps: ['1.1.2.20'],
  });
  assert.deepEqual(asked.at(-1), '1.1.2.20');
});

test('an IPv6 sender’s allowance for claimed addresses is its /48’s', async (t) => {
  const asked = noLookups(t);
  for (let i = 1; i <= 4; i++) {
    known(`2606:4700:10:${i}::/64`, VPN);
    await stampOf({
      headers: from(`2606:4700:10:${i}::1`),
      ownerMark: undefined,
      did: '',
      realIps: [`1.1.3.${2 * i - 1}`, `1.1.3.${2 * i}`],
    });
  }
  assert.equal(asked.length, 3);
  assert.equal(redis.store.get(`visitors:net:real-by:2606:4700:10::/48:${DAY()}`), 8);
});

test('one sender’s own addresses are looked up at most 20 times a day; the next sender still is', async (t) => {
  const asked = noLookups(t);
  const visit = (ip: string) =>
    stampOf({ headers: from(ip), ownerMark: undefined, did: '', realIps: [] });
  for (let i = 1; i <= 30; i++) await visit(`2606:4700:10:${i.toString(16)}::1`);
  assert.equal(asked.length, 20);
  // Only what is asked spends the day's budget.
  assert.equal(redis.store.get(`visitors:net:spent:${DAY()}`), 20);
  assert.deepEqual(
    redis.expires.filter((e) => e.key.includes(':by:')),
    [{ key: `visitors:net:by:2606:4700:10::/48:${DAY()}`, seconds: 2 * 86_400 }]
  );

  await visit('2606:4700:11:1::1');
  await visit('1.1.4.1');
  assert.deepEqual(asked.slice(20), ['2606:4700:11:1::1', '1.1.4.1']);

  // A sender past its allowance still reads what is cached, and spends nothing for it.
  known('2606:4700:10:99::/64', HOME);
  assert.equal((await visit('2606:4700:10:99::1')).set.net_kind, 'line');
  assert.equal(redis.store.get(`visitors:net:by:2606:4700:10::/48:${DAY()}`), 30);
});

test('a data centre with a real address behind it takes that network’s kind', async (t) => {
  noLookups(t);
  known('1.1.1.24', CLOUD);
  known('1.1.1.25', PHONE);
  const stamp = await stampOf({
    headers: from('1.1.1.24'),
    ownerMark: undefined,
    did: '',
    realIps: ['1.1.1.25'],
  });
  assert.equal(stamp.kind, 'quick look');
  assert.equal(stamp.set.real_ip, '1.1.1.25');
  assert.equal(stamp.set.via_kind, 'data-centre');
});

test('claimed addresses are not looked up for a visitor on an open network', async (t) => {
  noLookups(t);
  known('1.1.1.30', HOME);
  known('1.1.1.31', CLOUD);
  const stamp = await stampOf({
    headers: from('1.1.1.30'),
    ownerMark: undefined,
    did: 's',
    realIps: ['1.1.1.31'],
  });
  assert.equal(stamp.set.net_kind, 'line');
  assert.equal(redis.keys.includes('visitors:net2:1.1.1.31'), false);
  assert.equal(redis.store.has(`visitors:net:real:${DAY()}`), false);
});

test('past 100 a day, claimed addresses are not looked up', async (t) => {
  const asked = noLookups(t);
  known('1.1.1.32', VPN);
  redis.store.set(`visitors:net:real:${DAY()}`, 100);
  const stamp = await stampOf({
    headers: from('1.1.1.32'),
    ownerMark: undefined,
    did: 's',
    realIps: ['1.1.1.33'],
  });
  assert.equal(stamp.set.net_kind, 'vpn');
  assert.equal('real_ip' in stamp.set, false);
  assert.deepEqual(asked, []);

  // A claimed address already cached still resolves.
  known('1.1.1.34', HOME);
  const cached = await stampOf({
    headers: from('1.1.1.32'),
    ownerMark: undefined,
    did: 's',
    realIps: ['1.1.1.34'],
  });
  assert.equal(cached.set.real_ip, '1.1.1.34');
});

test('no platform address: no lookups, labels from the mark and what they did', async (t) => {
  const asked = noLookups(t);
  for (const headers of [
    from(),
    from('10.0.0.3'),
    new Headers({ 'x-forwarded-for': '1.1.1.40' }),
  ]) {
    const stamp = await stampOf({
      headers,
      ownerMark: undefined,
      did: '',
      realIps: ['1.1.1.41'],
    });
    assert.deepEqual(stamp, {
      kind: 'quick look',
      owner: false,
      set: { visitor_kind: 'quick look', your_wifi: false },
      unset: [],
    });
  }
  assert.deepEqual(asked, []);
  assert.deepEqual(redis.keys, []);
});

test('a Redis that never answers costs the network labels after 5 seconds, nothing more', async (t) => {
  noLookups(t);
  const logged = logs(t);
  t.mock.method(redis, 'mget', () => new Promise(() => {}));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = stampOf({
    headers: from('1.1.1.50'),
    ownerMark: undefined,
    did: 'c',
    realIps: [],
  });
  await tick();
  t.mock.timers.tick(LABEL_WAIT_MS - 1);
  await tick();
  let settled = false;
  void pending.then(() => (settled = true));
  await tick();
  assert.equal(settled, false);
  t.mock.timers.tick(1);
  const stamp = await pending;
  assert.equal(LABEL_WAIT_MS, 5_000);
  assert.deepEqual(stamp, {
    kind: 'reader',
    owner: false,
    set: { visitor_kind: 'reader', your_wifi: false, net_ip: '1.1.1.50' },
    unset: [],
  });
  assert.deepEqual(logged, ['analytics: visitor not labelled in full (timeout)']);
});

test('a Redis error on the daily count costs the network labels and logs its name', async (t) => {
  noLookups(t);
  const logged = logs(t);
  known('1.1.1.51', VPN);
  t.mock.method(redis, 'incrby', async () => {
    throw new TypeError('redis down at 1.1.1.51');
  });
  const stamp = await stampOf({
    headers: from('1.1.1.51'),
    ownerMark: undefined,
    did: '',
    realIps: ['1.1.1.52'],
  });
  assert.equal(stamp.kind, 'quick look');
  assert.equal('net_kind' in stamp.set, false);
  assert.deepEqual(logged, ['analytics: visitor not labelled in full (TypeError)']);
});

test('a failing proxycheck leaves the network unknown and the kind still decided', async (t) => {
  const logged = logs(t);
  t.mock.method(globalThis, 'fetch', async () => new Response('down', { status: 503 }));
  const stamp = await stampOf({
    headers: from('1.1.1.53'),
    ownerMark: undefined,
    did: 's',
    realIps: [],
  });
  assert.equal(stamp.kind, 'reader');
  assert.deepEqual(stamp.set, {
    visitor_kind: 'reader',
    your_wifi: false,
    net_ip: '1.1.1.53',
  });
  assert.ok(logged.every((line) => !line.includes('1.1.1.53')));
});
