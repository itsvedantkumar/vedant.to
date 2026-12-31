// Covers the order of the submission path in app/api/whisper/route.ts and what
// each refusal leaves behind. The route spends things in this order: cheap
// validation, token signature and age, rate limits and the daily cap, the VPN
// lookup, the token burn, then storage and mail. So:
//
//   - a refusal by a limit or a missing store (429, 503) burns no token and
//     writes no dedup key, and the same request succeeds once the cause clears;
//   - a request over quota never costs a proxycheck lookup;
//   - a proxycheck answer that carries no verdict is never cached as clean;
//   - the site stores at most 50 messages a day, whoever sends them and however
//     many arrive at once; a message that is not stored takes no place;
//   - a spent guess budget refuses every answer alike;
//   - the notification mail goes out after the response.
//
// Every outside service is faked (tests/fakes/): Upstash (@/lib/redis) by an
// in-memory map, @upstash/ratelimit by a limiter that answers whatever the
// test sets, R2 (@/lib/r2) by a recorder that can be switched off, Resend by a
// recorder, proxycheck by a fetch stub. next/server's after() records its
// task, since the real one throws outside a Next request scope.
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { SITE_URL, WHISPER_EMAIL } from '@/lib/constants';
import { stub } from '@/tests/alias-hook.mjs';
import { afterTasks } from '@/tests/fakes/next-server';
import { setR2 } from '@/tests/fakes/r2';
import { limiter, resetLimiter } from '@/tests/fakes/ratelimit';
import { setRedis } from '@/tests/fakes/redis';
import { mails, setSendResult } from '@/tests/fakes/resend';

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

  async decr(key: string): Promise<number> {
    const n = Number(this.strings.get(key) ?? 0) - 1;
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

const fake = new FakeRedis();
const puts: unknown[] = [];
const fakeR2 = { send: async (cmd: unknown) => void puts.push(cmd) };
let proxyCalls = 0;
let proxyAnswer: () => Response = () => Response.json({ status: 'ok' });

globalThis.fetch = async (input: string | URL | Request) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname !== 'proxycheck.io') throw new Error(`unexpected fetch ${url}`);
  proxyCalls++;
  return proxyAnswer();
};

stub('next/server', '@/tests/fakes/next-server');
stub('@/lib/redis', '@/tests/fakes/redis');
stub('@/lib/r2', '@/tests/fakes/r2');
stub('resend', '@/tests/fakes/resend');
stub('@upstash/ratelimit', '@/tests/fakes/ratelimit');
setRedis(fake);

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

// Dynamic, not static: the stubs have to be in place, and the env set, before
// the route and its imports load.
const { GET, POST } = await import('@/app/api/whisper/route');
const { NextRequest } = await import('next/server');

function setNodeEnv(value: 'test' | 'production'): void {
  Object.assign(process.env, { NODE_ENV: value });
}

beforeEach(() => {
  fake.reset();
  puts.length = 0;
  mails.length = 0;
  setSendResult();
  afterTasks.length = 0;
  proxyCalls = 0;
  proxyAnswer = () => Response.json({ status: 'ok' });
  resetLimiter();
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
}): InstanceType<typeof NextRequest> {
  return new NextRequest(`${SITE_URL}/api/whisper`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: SITE_URL,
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
  limiter.answer = () => ({ success: false });
  const refused = await POST(post({ body: submission(tok), ip: '203.0.113.1' }));
  assert.equal(refused.status, 429);
  assertNothingSpent();

  resetLimiter();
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
    limiter.answer = (prefix) => (prefix === 'whisper' ? answer() : { success: true });
    const res = await POST(post({ body: submission(await token()), ip: '203.0.113.3' }));
    assert.equal(res.status, 503);
    assertNothingSpent();
  });
}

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

test('a mail Resend refuses is logged, and the stored message still answers ok', async () => {
  setSendResult({ data: null, error: { name: 'rate_limit_exceeded', message: 'x' } });
  const res = await POST(post({ body: submission(await token()), ip: '203.0.113.8' }));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  const logged: unknown[][] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void logged.push(args);
  try {
    await Promise.all(afterTasks.map((task) => task()));
  } finally {
    console.error = original;
  }
  assert.equal(mails.length, 1);
  assert.deepEqual(logged, [
    [
      '[whisper] email send failed:',
      { name: 'rate_limit_exceeded', statusCode: undefined },
    ],
  ]);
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

test('a burst cannot store more than the daily cap', async () => {
  const minted = Date.now() - 4000;
  const requests = await Promise.all(
    Array.from({ length: 70 }, async (_, i) =>
      post({ body: submission(await token(QUIZ_ID, minted - i)), ip: `198.51.100.${i}` })
    )
  );
  const statuses = (await Promise.all(requests.map((req) => POST(req)))).map(
    (res) => res.status
  );
  assert.equal(puts.length, 50);
  assert.equal(statuses.filter((status) => status === 200).length, 50);
  assert.equal(statuses.filter((status) => status === 429).length, 20);
});

test('a message that is not stored takes no place in the day', async () => {
  const taken = () => fake.keys('whisper:accepted:').map((key) => fake.strings.get(key));
  const ip = '203.0.113.9';

  proxyAnswer = () => Response.json({ status: 'ok', [ip]: { proxy: 'yes' } });
  const proxied = await POST(post({ body: submission(await token()), ip }));
  assert.equal(proxied.status, 403);
  assert.deepEqual(taken(), ['0'], 'refused for its address');

  proxyAnswer = () => Response.json({ status: 'ok' });
  setR2({
    send: async () => {
      throw new Error('r2 down');
    },
  });
  const tok = await token();
  assert.equal((await POST(post({ body: submission(tok), ip }))).status, 500);
  assert.deepEqual(taken(), ['0'], 'not stored');

  setR2(fakeR2);
  assert.equal((await POST(post({ body: submission(tok), ip }))).status, 200);
  assert.deepEqual(taken(), ['1'], 'stored');
  assert.equal((await POST(post({ body: submission(tok), ip }))).status, 403);
  assert.deepEqual(taken(), ['1'], 'a used token');
  const again = await token(QUIZ_ID, Date.now() - 5000);
  assert.equal((await POST(post({ body: submission(again), ip }))).status, 200);
  assert.equal(puts.length, 1);
  assert.deepEqual(taken(), ['1'], 'a duplicate');
});

test('a spent guess budget answers a right and a wrong guess alike', async () => {
  limiter.answer = (prefix) => ({ success: prefix !== 'whisper-quiz' });
  const answers = [];
  for (const quizAnswer of [ANSWER, 'wrong']) {
    const res = await POST(
      post({
        body: { token: await token(), quizAnswer, quizOnly: true },
        ip: '203.0.113.10',
      })
    );
    answers.push([res.status, await res.json()]);
  }
  assert.deepEqual(answers, [
    [429, { error: 'slow down' }],
    [429, { error: 'slow down' }],
  ]);
});

test('the site-wide guess budget does not refuse a right answer', async () => {
  limiter.answer = (prefix) => ({ success: prefix !== 'whisper-quiz-global' });
  const res = await POST(post({ body: submission(await token()), ip: '203.0.113.11' }));
  assert.equal(res.status, 200);
});

test('the addresses of one IPv6 /64 share every budget and one question', async () => {
  const ids = new Map<string, Set<string>>();
  limiter.answer = (prefix, id) => {
    ids.set(prefix, (ids.get(prefix) ?? new Set()).add(id));
    return { success: true };
  };
  for (const ip of ['2001:db8:1:2::1', '2001:db8:1:2:aaaa::9']) {
    await GET(
      new NextRequest(`${SITE_URL}/api/whisper`, {
        headers: { 'x-vercel-forwarded-for': ip },
      })
    );
    await POST(post({ body: { token: await token(), quizAnswer: 'wrong' }, ip }));
    await POST(post({ body: submission(await token()), ip }));
  }
  const holder = '2001:db8:1:2::/64';
  assert.deepEqual(
    ['whisper-get', 'whisper-quiz', 'whisper'].map((prefix) => [
      ...(ids.get(prefix) ?? []),
    ]),
    [[holder], [holder], [holder]]
  );
  assert.deepEqual(fake.keys('whisper:wrong:'), [`whisper:wrong:${holder}`]);
});
