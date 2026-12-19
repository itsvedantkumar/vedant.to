// lib/visitors/whois.ts: who owns an address, from RDAP (the registry record)
// and reverse DNS over Cloudflare's DNS-over-HTTPS. Answers come from real
// responses recorded under tests/fixtures/whois (trimmed to the fields read);
// fetch is stubbed, so nothing here reaches the network.
import { afterEach, beforeEach, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { stub } from '@/tests/alias-hook.mjs';
import { setRedis } from '@/tests/fakes/redis';
import { VisitorRedis } from '@/tests/helpers/fake-visitor-redis';
import ARIN from './fixtures/whois/rdap-arin-8.8.8.8.json' with { type: 'json' };
import APNIC from './fixtures/whois/rdap-apnic-1.1.1.1.json' with { type: 'json' };
import PTR from './fixtures/whois/ptr-8.8.8.8.json' with { type: 'json' };
import PTR6 from './fixtures/whois/ptr-2001-4860-4860--8888.json' with { type: 'json' };
import NXDOMAIN from './fixtures/whois/ptr-nxdomain.json' with { type: 'json' };

stub('@/lib/redis', '@/tests/fakes/redis');
// Dynamic: the stub has to be in place before lib/visitors/whois loads.
const { lookupOwner } = await import('@/lib/visitors/whois');

const DAY = 86_400;
const NOTHING = { org: null, netName: null, range: null, country: null, hostname: null };

type Call = {
  url: string;
  accept: string | null;
  userAgent: string | null;
  signal: AbortSignal | null;
};

/** Stubs fetch: RDAP and DoH requests get `rdap` and `ptr` (a body, or a Response). */
function answer(t: TestContext, rdap: unknown, ptr: unknown): Call[] {
  const calls: Call[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({
      url,
      accept: new Headers(init.headers).get('accept'),
      userAgent: new Headers(init.headers).get('user-agent'),
      signal: init.signal ?? null,
    });
    const body = url.startsWith('https://rdap.org/') ? rdap : ptr;
    return body instanceof Response ? body : Response.json(body);
  });
  return calls;
}

function errors(t: TestContext): string[] {
  const lines: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => lines.push(args.join(' ')));
  return lines;
}

let store: VisitorRedis;
beforeEach(() => {
  store = new VisitorRedis();
  setRedis(store);
});
afterEach(() => setRedis(null));

test('names the owner of an ARIN address and its reverse DNS host, then caches it', async (t) => {
  const calls = answer(t, ARIN, PTR);
  assert.deepEqual(await lookupOwner('8.8.8.8'), {
    org: 'Google LLC',
    netName: 'GOGL',
    range: '8.8.8.0–8.8.8.255',
    country: null,
    hostname: 'dns.google',
  });
  assert.deepEqual(
    calls.map((c) => [c.url, c.accept]),
    [
      ['https://rdap.org/ip/8.8.8.8', 'application/rdap+json'],
      [
        'https://cloudflare-dns.com/dns-query?name=8.8.8.8.in-addr.arpa&type=PTR',
        'application/dns-json',
      ],
    ]
  );
  assert.ok(calls.every((c) => c.signal instanceof AbortSignal));
  // rdap.org answers 403 to Node fetch's default user agent.
  assert.ok(calls.every((c) => c.userAgent));
  assert.deepEqual(store.sets, [{ key: 'visitors:whois:8.8.8.8', ex: 30 * DAY }]);
});

test('takes the registrant over the first contact, and no PTR record as no host', async (t) => {
  answer(t, APNIC, NXDOMAIN);
  assert.deepEqual(await lookupOwner('1.1.1.1'), {
    org: 'APNIC Research and Development',
    netName: 'APNIC-LABS',
    range: '1.1.1.0–1.1.1.255',
    country: 'AU',
    hostname: null,
  });
  // Both sources answered, so the missing host is an answer worth keeping.
  assert.deepEqual(store.sets, [{ key: 'visitors:whois:1.1.1.1', ex: 30 * DAY }]);
});

test('asks for an IPv6 host by its nibbles under ip6.arpa', async (t) => {
  const calls = answer(t, ARIN, PTR6);
  const owner = await lookupOwner('2001:4860:4860::8888');
  assert.equal(owner.hostname, 'dns.google');
  assert.equal(
    calls[1].url,
    'https://cloudflare-dns.com/dns-query?name=8.8.8.8.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.6.8.4.0.6.8.4.1.0.0.2.ip6.arpa&type=PTR'
  );
  await lookupOwner('2606:4700::6810:84E5');
  assert.equal(
    calls[3].url,
    'https://cloudflare-dns.com/dns-query?name=5.e.4.8.0.1.8.6.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.0.7.4.6.0.6.2.ip6.arpa&type=PTR'
  );
});

test('never looks up a private, local or malformed address', async (t) => {
  const calls = answer(t, ARIN, PTR);
  for (const ip of [
    '10.0.0.1',
    '192.168.1.20',
    '127.0.0.1',
    '::1',
    'fe80::1',
    'nope',
    // Reserved ranges, and text that would travel into the lookup URL.
    '203.0.113.9',
    '2001:db8::1',
    '2001:db8::1%2F..',
    '8.8.8.8/../x',
    '8.8.8.8?x',
  ]) {
    assert.deepEqual(await lookupOwner(ip), NOTHING);
  }
  assert.equal(calls.length, 0);
  assert.deepEqual(store.keys, []);
});

test('a lookup that runs out of time yields nulls, logs its name only, caches nothing', async (t) => {
  const limits: number[] = [];
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    limits.push(ms);
    return AbortSignal.abort(new DOMException('timed out', 'TimeoutError'));
  });
  t.mock.method(globalThis, 'fetch', (_url: string, init: RequestInit) =>
    Promise.reject(init.signal?.reason)
  );
  const lines = errors(t);
  assert.deepEqual(await lookupOwner('8.8.8.8'), NOTHING);
  assert.deepEqual(limits, [3_000, 3_000]);
  assert.deepEqual(lines.toSorted(), [
    'analytics: address owner lookup failed (ptr TimeoutError)',
    'analytics: address owner lookup failed (rdap TimeoutError)',
  ]);
  assert.deepEqual(store.sets, []);
});

test('one failed source keeps the other and is not cached', async (t) => {
  answer(t, ARIN, new Response('busy', { status: 502 }));
  const lines = errors(t);
  const owner = await lookupOwner('8.8.8.8');
  assert.equal(owner.org, 'Google LLC');
  assert.equal(owner.hostname, null);
  assert.deepEqual(lines, ['analytics: address owner lookup failed (ptr 502)']);
  assert.ok(lines.every((line) => !line.includes('8.8.8.8')));
  assert.deepEqual(store.sets, []);
});

test('caps every string at 120 characters and drops fields of the wrong type', async (t) => {
  const long = 'n'.repeat(300);
  answer(
    t,
    {
      name: long,
      country: 7,
      startAddress: '1.1.1.0',
      entities: [
        { roles: ['registrant'], vcardArray: ['vcard', [['fn', {}, 'text', long]]] },
      ],
    },
    { Status: 0, Answer: [{ type: 12, data: `${'h'.repeat(300)}.` }] }
  );
  assert.deepEqual(await lookupOwner('1.1.1.9'), {
    org: 'n'.repeat(120),
    netName: 'n'.repeat(120),
    range: null,
    country: null,
    hostname: 'h'.repeat(120),
  });
});

test('a cached owner is returned without any request', async (t) => {
  const cached = { ...NOTHING, org: 'Google LLC', hostname: 'dns.google' };
  store.store.set('visitors:whois:8.8.8.8', cached);
  const calls = answer(t, ARIN, PTR);
  assert.deepEqual(await lookupOwner('8.8.8.8'), cached);
  assert.equal(calls.length, 0);
});

test('looks up anyway when Redis is down or not set up', async (t) => {
  answer(t, ARIN, PTR);
  const lines = errors(t);
  store.broken = true;
  assert.equal((await lookupOwner('8.8.8.8')).org, 'Google LLC');
  assert.deepEqual(lines, ['analytics: address owner lookup failed (redis Error)']);
  setRedis(null);
  assert.equal((await lookupOwner('8.8.8.8')).hostname, 'dns.google');
});
