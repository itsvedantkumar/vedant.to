// Saving the dashboard's verdicts on visitors back to PostHog as person
// properties, through the capture API with the public project token. It must
// never throw (the page is right without it) and never log the token.
import { afterEach, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { type PersonUpdate, setPersonProperties } from '@/lib/posthog/capture';

const TOKEN = 'phc_capture_test_token';

afterEach(() => {
  delete process.env.NEXT_PUBLIC_POSTHOG_KEY;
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
