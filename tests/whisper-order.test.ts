// Covers the order of the submission path in app/api/whisper/route.ts and what
// each refusal leaves behind. The route spends things in this order: cheap
// validation, token signature and age, rate limits and the daily cap, the VPN
// lookup, the token burn, then storage and mail. So:
//
//   - a refusal by a limit or a missing store (429, 503) burns no token and
//     writes no dedup key, and the same request succeeds once the cause clears;
//   - a request over quota never costs a proxycheck lookup;
//   - a proxycheck answer that carries no verdict is never cached as clean;
//   - the site stores at most 50 messages a day, whoever sends them;
//   - the notification mail goes out after the response.
//
// Every outside service is faked: Upstash (@/lib/redis) by an in-memory map,
// @upstash/ratelimit by a limiter that answers whatever globalThis.__limit
// says, R2 (@/lib/r2) by a recorder that can be switched off, Resend by a
// recorder, proxycheck by a fetch stub. next/server's after() records its
// task, since the real one throws outside a Next request scope.
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { LEGACY_URL, SITE_URL, WHISPER_EMAIL } from '@/lib/constants';

type SetOpts = { nx?: boolean; ex?: number };

class FakeRedis {
  strings = new Map<string, string>();
  ttls = new Map<string, number>();

  reset(): void {
    this.strings.clear();
    this.ttls.clear();
  }

  keys(prefix: string): string[] {
    return [...this.strings.keys()].filter((k) => k.startsWith(prefix));
  }

  // Upstash serialises with JSON.stringify and parses replies back.
  async get(key: string): Promise<unknown> {
    const raw = this.strings.get(key);
    return raw === undefined ? null : JSON.parse(raw);
  }

  async set(key: string, value: unknown, opts: SetOpts = {}): Promise<'OK' | null> {
    if (opts.nx && this.strings.has(key)) return null;
    this.strings.set(key, JSON.stringify(value));
    if (opts.ex !== undefined) this.ttls.set(key, opts.ex);
    return 'OK';
  }

  async incr(key: string): Promise<number> {
    const n = Number(this.strings.get(key) ?? 0) + 1;
    this.strings.set(key, String(n));
    return n;
  }

  async expire(key: string, seconds: number): Promise<number> {
    this.ttls.set(key, seconds);
    return 1;
  }

  async del(key: string): Promise<number> {
    this.ttls.delete(key);
    return this.strings.delete(key) ? 1 : 0;
  }
}

type LimitAnswer = { success: boolean; reason?: string };

const fake = new FakeRedis();
const puts: unknown[] = [];
const mails: unknown[] = [];
const fakeR2 = { send: async (cmd: unknown) => void puts.push(cmd) };
let afterTasks: (() => unknown)[] = [];
let proxyCalls = 0;
let proxyAnswer: () => Response = () => Response.json({ status: 'ok' });

Reflect.set(globalThis, '__fakeRedis', fake);
Reflect.set(globalThis, '__fakeR2', fakeR2);
Reflect.set(globalThis, '__mails', mails);
Reflect.set(globalThis, '__after', (task: () => unknown) => afterTasks.push(task));
Reflect.set(globalThis, '__limit', undefined);

globalThis.fetch = async (input: string | URL | Request) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname !== 'proxycheck.io') throw new Error(`unexpected fetch ${url}`);
  proxyCalls++;
  return proxyAnswer();
};

register(
  'data:text/javascript,' +
    encodeURIComponent(
      `export async function resolve(specifier, context, nextResolve) {
         const stub = (code) => ({
           url: 'data:text/javascript,' + encodeURIComponent(code),
           shortCircuit: true,
         });
         if (specifier === 'next/server') {
           const real = await nextResolve('next/server.js', context);
           return stub(
             'export * from ' + JSON.stringify(real.url) + ';' +
             'export function after(task) { globalThis.__after(task); }'
           );
         }
         if (specifier === '@/lib/redis') {
           return stub('export const redis = globalThis.__fakeRedis;');
         }
         if (specifier === '@/lib/r2') {
           return stub(
             'export let r2 = globalThis.__fakeR2;' +
             'globalThis.__setR2 = (v) => { r2 = v; };'
           );
         }
         if (specifier === 'resend') {
           return stub(
             'export class Resend {' +
             '  emails = { send: async (m) => { globalThis.__mails.push(m); return {}; } };' +
             '}'
           );
         }
         if (specifier === '@upstash/ratelimit') {
           return stub(
             'export class Ratelimit {' +
             '  static slidingWindow() { return null; }' +
             '  constructor(opts) { this.prefix = opts.prefix; }' +
             '  async limit(id) {' +
             '    const f = globalThis.__limit;' +
             '    return f ? f(this.prefix, id) : { success: true };' +
             '  }' +
             '}'
           );
         }
         return nextResolve(specifier, context);
       }`
    ),
  import.meta.url
);

const SECRET = 'test-whisper-token-secret';
const QUIZ_ID = 'q1';
const ANSWER = 'the answer';
process.env.WHISPER_BUCKET_NAME = 'test-bucket';
process.env.WHISPER_TOKEN_SECRET = SECRET;
process.env.WHISPER_QUIZ = JSON.stringify([
  { id: QUIZ_ID, question: 'test question?', answers: [ANSWER] },
]);
process.env.RESEND_API_KEY = 'test-resend-key';
process.env.WHISPER_TO_EMAIL = WHISPER_EMAIL;

// Dynamic, not static: the resolve hook above has to be registered, and the
// env set, before the route and its imports load.
const { POST } = await import('@/app/api/whisper/route');
const { NextRequest } = await import('next/server');

function setR2(value: typeof fakeR2 | null): void {
  (Reflect.get(globalThis, '__setR2') as (v: unknown) => void)(value);
}

function setLimit(answer: ((prefix: string) => LimitAnswer) | undefined): void {
  Reflect.set(globalThis, '__limit', answer);
}

function setNodeEnv(value: 'test' | 'production'): void {
  Object.assign(process.env, { NODE_ENV: value });
}

beforeEach(() => {
  fake.reset();
  puts.length = 0;
  mails.length = 0;
  afterTasks = [];
  proxyCalls = 0;
  proxyAnswer = () => Response.json({ status: 'ok' });
  setLimit(undefined);
  setR2(fakeR2);
  setNodeEnv('test');
});

async function hmac(data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(SECRET),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

/** Validly signed; the default `minted` clears the 3 s minimum age. */
async function token(quizId = QUIZ_ID, minted = Date.now() - 4000): Promise<string> {
  const ts = minted.toString(36);
  return `${ts}.${quizId}.${await hmac(`${ts}.${quizId}`)}`;
}

function post(opts: {
  body: Record<string, unknown>;
  ip: string;
  origin?: string;
}): InstanceType<typeof NextRequest> {
  return new NextRequest(`${SITE_URL}/api/whisper`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: opts.origin ?? SITE_URL,
      'x-vercel-forwarded-for': opts.ip,
    },
    body: JSON.stringify(opts.body),
  });
}

function submission(tok: string, message = 'hello there'): Record<string, unknown> {
  return { token: tok, quizAnswer: ANSWER, message };
}

/** Nothing a refused request may leave behind. */
function assertNothingSpent(): void {
  assert.deepEqual(fake.keys('whisper:token:'), [], 'token burned');
  assert.deepEqual(fake.keys('whisper:dedup:'), [], 'dedup key written');
  assert.equal(puts.length, 0, 'message stored');
}

test('a rate-limited submission keeps its token for after the limit clears', async () => {
  const tok = await token();
  setLimit(() => ({ success: false }));
  const refused = await POST(post({ body: submission(tok), ip: '203.0.113.1' }));
  assert.equal(refused.status, 429);
  assertNothingSpent();

  setLimit(undefined);
  const accepted = await POST(post({ body: submission(tok), ip: '203.0.113.1' }));
  assert.equal(accepted.status, 200);
  assert.equal(puts.length, 1);
});

test('a missing store is 503 and spends nothing: the retry is stored', async () => {
  const tok = await token();
  setR2(null);
  const refused = await POST(post({ body: submission(tok), ip: '203.0.113.2' }));
  assert.equal(refused.status, 503);
  assertNothingSpent();

  setR2(fakeR2);
  const retried = await POST(post({ body: submission(tok), ip: '203.0.113.2' }));
  assert.equal(retried.status, 200);
  assert.equal(puts.length, 1, 'the retry was answered ok but never stored');
});

for (const [name, answer] of [
  ['times out', () => ({ success: true, reason: 'timeout' })],
  [
    'throws',
    () => {
      throw new Error('upstash down');
    },
  ],
] as const) {
  test(`in production, a limiter that ${name} fails closed with 503 and spends nothing`, async () => {
    setNodeEnv('production');
    setLimit((prefix) => (prefix === 'whisper' ? answer() : { success: true }));
    const res = await POST(post({ body: submission(await token()), ip: '203.0.113.3' }));
    assert.equal(res.status, 503);
    assertNothingSpent();
  });
}

test('a legacy submission over quota never reaches proxycheck', async () => {
  setLimit((prefix) => ({ success: prefix !== 'whisper-legacy' }));
  const res = await POST(
    post({
      body: { token: await token('!legacy'), message: 'hello there' },
      ip: '203.0.113.4',
      origin: LEGACY_URL,
    })
  );
  assert.equal(res.status, 429);
  assert.equal(proxyCalls, 0);
});

for (const [name, answer] of [
  ['denied', () => Response.json({ status: 'denied', message: 'queries exhausted' })],
  ['error', () => Response.json({ status: 'error', message: 'bad request' })],
  ['with no entry for the IP', () => Response.json({ status: 'ok' })],
] as const) {
  test(`a proxycheck answer ${name} is cached as unknown, briefly`, async () => {
    proxyAnswer = answer;
    const ip = '203.0.113.5';
    // The guess path consults proxycheck from the third wrong answer on.
    for (let i = 0; i < 3; i++) {
      const res = await POST(
        post({ body: { token: await token(), quizAnswer: 'wrong' }, ip })
      );
      assert.equal(res.status, 403);
    }
    assert.equal(proxyCalls, 1);
    assert.equal(await fake.get(`whisper:proxy:${ip}`), 'unknown');
    assert.equal(fake.ttls.get(`whisper:proxy:${ip}`), 60);
  });
}

test('the 51st accepted message of the day is refused', async () => {
  // One timestamp per token: the signature, and so the burn key, follows it.
  const minted = Date.now() - 4000;
  for (let i = 0; i < 50; i++) {
    const res = await POST(
      post({ body: submission(await token(QUIZ_ID, minted - i)), ip: `198.51.100.${i}` })
    );
    assert.equal(res.status, 200, `message ${i + 1}`);
  }
  assert.equal(puts.length, 50);

  const last = await token(QUIZ_ID, minted - 50);
  const res = await POST(post({ body: submission(last), ip: '198.51.100.200' }));
  assert.equal(res.status, 429);
  assert.equal(puts.length, 50);
  assert.equal(await fake.get(`whisper:token:${last.split('.')[2]}`), null);
});

test('the mail goes out after the response', async () => {
  const res = await POST(post({ body: submission(await token()), ip: '203.0.113.6' }));
  assert.equal(res.status, 200);
  assert.equal(mails.length, 0);
  assert.equal(afterTasks.length, 1);
  await Promise.all(afterTasks.map((task) => task()));
  assert.equal(mails.length, 1);
});

test('a valid token is single-use', async () => {
  const tok = await token();
  const first = await POST(post({ body: submission(tok), ip: '203.0.113.7' }));
  assert.equal(first.status, 200);
  const replay = await POST(
    post({ body: submission(tok, 'a different message'), ip: '203.0.113.7' })
  );
  assert.equal(replay.status, 403);
  assert.equal((await replay.json()).error, 'invalid token');
  assert.equal(puts.length, 1);
});
