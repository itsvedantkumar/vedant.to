// Covers the metering in app/api/redact/route.ts: both budgets are spent
// before the scrypt compare, so a denied or unreachable limiter refuses even
// the right password. tests/redact-route.test.ts runs without Redis; this file
// makes @/lib/redis truthy so the route builds its limiters (its SET NX answers
// "already notified", so no unlock notice is sent), and the limiter stub
// answers with globalThis.__limitResult ('throw' makes it reject).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { SITE_URL } from '@/lib/constants';
import { encryptLine } from '@/lib/redact';

register(
  'data:text/javascript,' +
    encodeURIComponent(
      `export function resolve(specifier, context, nextResolve) {
         if (specifier === 'next/server') return nextResolve('next/server.js', context);
         if (specifier === '@/lib/redis') {
           return {
             url: 'data:text/javascript,export const redis = { async set() { return null; } };',
             shortCircuit: true,
           };
         }
         if (specifier === '@upstash/ratelimit') {
           return {
             url: 'data:text/javascript,' + encodeURIComponent(
               'export class Ratelimit {' +
               '  static slidingWindow() { return null; }' +
               '  async limit() {' +
               '    const result = globalThis.__limitResult ?? { success: true };' +
               '    if (result === "throw") throw new Error("upstash unreachable");' +
               '    return result;' +
               '  }' +
               '}'
             ),
             shortCircuit: true,
           };
         }
         return nextResolve(specifier, context);
       }`
    ),
  import.meta.url
);

const PASSWORD = 'misery loves tests';
process.env.REDACTED_LINES = JSON.stringify({
  birthday: await encryptLine('secret line', PASSWORD),
});

// Dynamic, not static: the resolve hook above has to be registered before the
// route and its imports load, and static imports are hoisted above it.
const { POST } = await import('@/app/api/redact/route');
const { NextRequest } = await import('next/server');

function post(): InstanceType<typeof NextRequest> {
  const raw = JSON.stringify({ id: 'birthday', password: PASSWORD });
  return new NextRequest(`${SITE_URL}/api/redact`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(raw)),
      origin: SITE_URL,
      'x-vercel-forwarded-for': '1.2.3.4',
    },
    body: raw,
  });
}

async function inProduction<T>(limitResult: unknown, run: () => Promise<T>): Promise<T> {
  const nodeEnv = process.env.NODE_ENV;
  Object.assign(process.env, { NODE_ENV: 'production' });
  Reflect.set(globalThis, '__limitResult', limitResult);
  try {
    return await run();
  } finally {
    Reflect.deleteProperty(globalThis, '__limitResult');
    Object.assign(process.env, { NODE_ENV: nodeEnv });
  }
}

test('a denied budget answers 429 even for the right password', async () => {
  const res = await inProduction({ success: false }, () => POST(post()));
  assert.equal(res.status, 429);
  assert.deepEqual(await res.json(), { error: 'slow down' });
});

test('a limiter timeout in production refuses with 503', async () => {
  // Upstash answers a call that outlived its timeout with success: true, so
  // taking that at face value would let every guess through unmetered.
  const res = await inProduction({ success: true, reason: 'timeout' }, () =>
    POST(post())
  );
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: 'unavailable' });
});

test('a limiter error in production refuses with 503', async () => {
  const res = await inProduction('throw', () => POST(post()));
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: 'unavailable' });
});

test('an allowed budget still opens the line in production', async () => {
  const res = await inProduction({ success: true }, () => POST(post()));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { texts: { birthday: 'secret line' } });
});
