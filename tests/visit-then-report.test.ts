// Covers proxy.ts and app/api/seen/route.ts together, as one browser meets
// them: a page load, then the page script's hello. The hello must not undo
// what the page view knew: a reader who came back has stayed, so the report
// that follows labels them a reader too, not a quick look.
import { afterEach, beforeEach, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { NextFetchEvent } from 'next/server';
import { stub } from '@/tests/alias-hook.mjs';
import { setRedis } from '@/tests/fakes/redis';
import { VisitorRedis } from '@/tests/helpers/fake-visitor-redis';
import type { Network } from '@/lib/visitors/network';

stub('@upstash/ratelimit', '@/tests/fakes/ratelimit');
stub('@/lib/redis', '@/tests/fakes/redis');

process.env.KEYSTATIC_SESSION_SECRET = 'visit-then-report-secret-at-least-32-chars';

// Dynamic, not static: the stubs have to be in place before these modules load.
const { proxy } = await import('@/proxy');
const { POST } = await import('@/app/api/seen/route');
const { NextRequest } = await import('next/server');
const { SITE_HOST } = await import('@/lib/constants');

const VID = '0193f3a4-5b6c-7d8e-9f01-23456789abcd';
const IP = '1.1.1.9';
const CHROME =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';
const HOME: Network = { name: 'act fibernet', kind: 'line', asn: 'AS24309', org: null };

/** VisitorRedis with the INCR the hourly cap uses. */
class RouteRedis extends VisitorRedis {
  async incr(key: string): Promise<number> {
    return this.incrby(key, 1);
  }
}

beforeEach(() => {
  const redis = new RouteRedis();
  redis.store.set(`visitors:net2:${IP}`, HOME);
  setRedis(redis);
  process.env.NEXT_PUBLIC_POSTHOG_KEY = 'phc_visit_then_report_token';
  process.env.VERCEL_ENV = 'production';
});

afterEach(() => {
  setRedis(null);
  delete process.env.NEXT_PUBLIC_POSTHOG_KEY;
  delete process.env.VERCEL_ENV;
});

/** Every event sent to PostHog; networks come from the cache, proxycheck is never reached. */
function capturing(
  t: TestContext
): { event: string; properties: Record<string, unknown> }[] {
  const sent: { event: string; properties: Record<string, unknown> }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(String(url), 'https://us.i.posthog.com/batch/');
    sent.push(...JSON.parse(String(init.body)).batch);
    return Response.json({ status: 'Ok' });
  });
  return sent;
}

/** A browser's cookie jar: each response's Set-Cookie names and values, kept for the next request. */
function jarAfter(jar: Map<string, string>, res: Response): string {
  for (const line of res.headers.getSetCookie()) {
    const [pair] = line.split(';');
    const at = pair.indexOf('=');
    jar.set(pair.slice(0, at), pair.slice(at + 1));
  }
  return [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
}

test('a returning reader’s hello keeps the page view’s reader, not a quick look', async (t) => {
  const sent = capturing(t);
  const jar = new Map([['vid', VID]]);
  const waiting: Promise<unknown>[] = [];
  const page = await proxy(
    new NextRequest(`https://${SITE_HOST}/`, {
      headers: {
        host: SITE_HOST,
        'x-vercel-forwarded-for': IP,
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
        accept: 'text/html',
        'user-agent': CHROME,
        cookie: `vid=${VID}`,
      },
    }),
    {
      waitUntil: (p: Promise<unknown>) => void waiting.push(p),
    } as unknown as NextFetchEvent
  );
  await Promise.all(waiting);
  const cookie = jarAfter(jar, page);

  // The hello: WebRTC found nothing and the script has seen no level yet.
  const hello = await POST(
    new NextRequest(`https://${SITE_HOST}/api/seen`, {
      method: 'POST',
      headers: {
        host: SITE_HOST,
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
        'user-agent': CHROME,
        'x-vercel-forwarded-for': IP,
        cookie,
      },
      body: '{}',
    })
  );
  assert.equal(hello.status, 204);

  assert.deepEqual(
    sent.map(({ event, properties }) => [event, properties.did, properties.kind]),
    [
      ['server_pageview', 's', 'reader'],
      ['visitor_report', 's', 'reader'],
    ]
  );
  assert.equal(
    (sent[1].properties.$set as Record<string, unknown>).visitor_kind,
    'reader'
  );
  jarAfter(jar, hello);
  assert.equal(jar.get('vd'), 's');
});
