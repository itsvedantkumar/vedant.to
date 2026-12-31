// Covers app/api/redact/route.ts: the only path to a redacted line's plaintext.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { SITE_URL } from '@/lib/constants';
import { generateRecoveryKeyPair } from '@/lib/diary/crypto.mjs';
import { wrapRedactKey } from '@/lib/redact';
import { sealLine } from '@/lib/redact-line.mjs';

// The preload sets NODE_ENV=test and strips Redis, so the localhost origin
// below is accepted and a missing Redis degrades to "no limiter" instead of
// 503 (the 503 branch is asserted separately by flipping NODE_ENV).
const PASSWORD = 'misery loves tests';
const TEXT = 'secret line';
const OTHER_TEXT = 'the other secret line\n\nwith a second paragraph';
const { publicJwk, privateJwk } = await generateRecoveryKeyPair();
const BIRTHDAY = await sealLine(TEXT, publicJwk);
const INTERNS = await sealLine(OTHER_TEXT, publicJwk);
// Sealed to a key this site does not hold.
const FOREIGN = await sealLine('x', (await generateRecoveryKeyPair()).publicJwk);
process.env.REDACT_KEY = JSON.stringify(await wrapRedactKey(privateJwk, PASSWORD));

const { POST } = await import('@/app/api/redact/route');
const { NextRequest } = await import('next/server');

const good = { lines: [BIRTHDAY], password: PASSWORD, page: '/sidequests' };

function post(
  body: unknown,
  { origin = 'http://localhost:3000', length }: { origin?: string; length?: string } = {}
): InstanceType<typeof NextRequest> {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  return new NextRequest('http://localhost:3000/api/redact', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-length': length ?? String(Buffer.byteLength(raw)),
      ...(origin ? { origin } : {}),
    },
    body: raw,
  });
}

test('right password returns the words of every line sent, uncached', async () => {
  const res = await POST(post({ ...good, lines: [BIRTHDAY, INTERNS] }));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  // One password, one prompt: the page's other strips are paid for too.
  assert.deepEqual(await res.json(), {
    texts: { [BIRTHDAY]: TEXT, [INTERNS]: OTHER_TEXT },
  });
});

test('a sibling this key cannot open is left out, the rest still open', async () => {
  const res = await POST(post({ ...good, lines: [BIRTHDAY, FOREIGN] }));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { texts: { [BIRTHDAY]: TEXT } });
});

test('a clicked line this key cannot open is an error, not a wrong password', async (t) => {
  const logged = t.mock.method(console, 'error', () => {});
  const res = await POST(post({ ...good, lines: [FOREIGN, BIRTHDAY] }));
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: 'unreadable' });
  assert.equal(logged.mock.callCount(), 1);
  assert.doesNotMatch(String(logged.mock.calls[0].arguments), /r1\.|misery/);
});

test('a wrong password is 401 and tells nothing about the lines', async () => {
  for (const lines of [[BIRTHDAY], [FOREIGN]]) {
    const res = await POST(post({ ...good, lines, password: 'nope' }));
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: 'wrong' });
  }
});

test('cross-origin and missing origin are refused before any work', async () => {
  for (const origin of ['https://evil.example', '']) {
    assert.equal((await POST(post(good, { origin }))).status, 403);
  }
});

test('malformed bodies are 400 and never echo input', async () => {
  for (const body of [
    '{',
    { ...good, lines: undefined },
    { ...good, lines: [] },
    { ...good, lines: ['plain words'] },
    { ...good, lines: [BIRTHDAY, 'plain words'] },
    { ...good, lines: Array(201).fill(BIRTHDAY) },
    { ...good, password: '' },
    { ...good, password: 'x'.repeat(257) },
    { ...good, page: undefined },
    { ...good, page: 'https://evil.example/' },
    { ...good, page: '/a\nlines: 9' },
    // What a tab opened before sealed lines still sends.
    { id: 'birthday', password: PASSWORD },
  ]) {
    const res = await POST(post(body));
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 80));
    assert.deepEqual(await res.json(), { error: 'bad request' });
  }
});

test('an oversized body is refused, whatever its length header claims', async () => {
  const body = { ...good, padding: 'x'.repeat(512 * 1024) };
  assert.equal((await POST(post(body))).status, 413);
  assert.equal((await POST(post(body, { length: '10' }))).status, 413);
});

async function withEnv(
  t: TestContext,
  env: Record<string, string>,
  run: () => Promise<void>
) {
  const before = { ...process.env };
  const logged = t.mock.method(console, 'error', () => {});
  Object.assign(process.env, env);
  try {
    await run();
  } finally {
    for (const key of Object.keys(env)) process.env[key] = before[key];
  }
  return logged.mock.calls.map((call) => String(call.arguments)).join('\n');
}

test('without a usable REDACT_KEY the route answers 503 and logs no value', async (t) => {
  for (const key of ['', 'SECRET-MARKER', '{"salt":"SECRET-MARKER"}']) {
    const logged = await withEnv(t, { REDACT_KEY: key }, async () => {
      const res = await POST(post(good));
      assert.equal(res.status, 503);
      assert.deepEqual(await res.json(), { error: 'unavailable' });
    });
    assert.match(logged, /REDACT_KEY is missing or malformed/);
    assert.doesNotMatch(logged, /SECRET-MARKER/);
    t.mock.restoreAll();
  }
});

test('production without Redis fails closed with 503', async (t) => {
  await withEnv(t, { NODE_ENV: 'production' }, async () => {
    const res = await POST(post(good, { origin: SITE_URL }));
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { error: 'unavailable' });
  });
});

test('reading stops once a body passes the cap', async () => {
  let cancelled = false;
  let chunks = 0;
  const body = new ReadableStream<Uint8Array>({
    // 6.4 MB if it is read to the end.
    pull(controller) {
      controller.enqueue(new Uint8Array(64 * 1024).fill(0x20));
      if (++chunks === 100) controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  const res = await POST(
    new NextRequest('http://localhost:3000/api/redact', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
      body,
      duplex: 'half',
    })
  );
  assert.equal(res.status, 413);
  assert.ok(cancelled, 'the body stream was left open');
});
