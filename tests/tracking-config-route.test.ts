// Covers app/mx/array/[token]/config/route.ts: the page script's remote config,
// fetched from PostHog for the site's own project only, with the `analytics`
// key removed so the script keeps posting events to /mx/e/ (a path no tracker
// list names) instead of the /i/v0/e/ PostHog's config would point it at.
import { afterEach, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { GET } from '@/app/mx/array/[token]/config/route';
import { SITE_URL } from '@/lib/constants';

const TOKEN = 'phc_config_route_test_token';

const UPSTREAM = {
  sessionRecording: { endpoint: '/s/' },
  supportedCompression: ['gzip', 'gzip-js'],
  analytics: { endpoint: '/i/v0/e/' },
  heatmaps: true,
  hasFeatureFlags: false,
};

afterEach(() => {
  delete process.env.NEXT_PUBLIC_POSTHOG_KEY;
});

function ask(token: string) {
  const req = new NextRequest(`https://example.test/mx/array/${token}/config`);
  return GET(req, { params: Promise.resolve({ token }) });
}

type Call = { url: string; init: RequestInit };

function upstream(t: TestContext, respond: () => Response | Promise<Response>): Call[] {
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

test('the site’s own project gets PostHog’s config without the events endpoint', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  const calls = upstream(t, () =>
    Response.json(UPSTREAM, { headers: { 'Cache-Control': 'public, max-age=300' } })
  );
  const res = await ask(TOKEN);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'public, max-age=300');
  assert.match(res.headers.get('content-type') ?? '', /^application\/json/);
  assert.deepEqual(
    await res.json(),
    Object.fromEntries(Object.entries(UPSTREAM).filter(([name]) => name !== 'analytics'))
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `https://us.i.posthog.com/array/${TOKEN}/config`);
  assert.equal(calls[0].init.cache, 'no-store');
  assert.ok(calls[0].init.signal instanceof AbortSignal);
  assert.equal(new Headers(calls[0].init.headers).get('origin'), SITE_URL);
});

test('replay settings, which PostHog gives only the site’s own origin, reach the page', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  const replay = {
    endpoint: '/s/',
    scriptConfig: { script: 'posthog-recorder' },
    masking: { maskAllInputs: true },
  };
  // As PostHog answers: a request from any other origin, or none, gets
  // `sessionRecording: false`, and the page script never starts recording.
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const origin = new Headers(init.headers).get('origin');
    return Response.json({ sessionRecording: origin === SITE_URL ? replay : false });
  });
  const res = await ask(TOKEN);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { sessionRecording: replay });
});

test('any other token, or none configured, is 404 and asks PostHog nothing', async (t) => {
  const calls = upstream(t, () => Response.json(UPSTREAM));
  assert.equal((await ask(TOKEN)).status, 404);
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  for (const other of ['phc_someone_else', `${TOKEN}x`, '..%2F..%2Fbatch', '']) {
    assert.equal((await ask(other)).status, 404, other);
  }
  assert.deepEqual(calls, []);
});

test('gives up on PostHog after 3 seconds: 502 with an empty config and one log line', async (t) => {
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
  const res = await ask(TOKEN);
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), {});
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.deepEqual(asked, [3000]);
  assert.deepEqual(logged, ['analytics: remote config not served (TimeoutError)']);
});

test('a refusal or a body that is not a config is a 502, logged without the token', async (t) => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  const logged = captureLog(t);
  let answer = () => new Response(`no such project ${TOKEN}`, { status: 500 });
  upstream(t, () => answer());
  for (const next of [
    () => new Response('<html>', { status: 200 }),
    () => Response.json(['not', 'an', 'object']),
    () => Response.json(null),
  ]) {
    const res = await ask(TOKEN);
    assert.equal(res.status, 502);
    assert.deepEqual(await res.json(), {});
    answer = next;
  }
  assert.equal((await ask(TOKEN)).status, 502);
  assert.deepEqual(logged, [
    'analytics: remote config not served (HTTP 500)',
    'analytics: remote config not served (SyntaxError)',
    'analytics: remote config not served (not an object)',
    'analytics: remote config not served (not an object)',
  ]);
});
