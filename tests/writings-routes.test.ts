// /api/dashboard/writings (POST) and /api/dashboard/writings/<id> (PUT,
// DELETE), with the real guard and session signer against an in-memory
// Upstash. Each refusal is a row of the dashboard abuse list: no session,
// a forged session, the enroll token, a cross-origin caller, a huge body, a
// bad id, and the store missing its Redis or its key.
import { afterEach, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { stub } from '@/tests/alias-hook.mjs';
import { setRedis } from '@/tests/fakes/redis';
import { FakeWritingsRedis } from '@/tests/helpers/fake-writings-redis';
import { SITE_HOST, SITE_URL } from '@/lib/constants';

const fake = new FakeWritingsRedis();
stub('@/lib/redis', '@/tests/fakes/redis');
stub('@upstash/ratelimit', '@/tests/fakes/ratelimit');
setRedis(fake);

const SECRET = 'writings-routes-session-secret-32-chars!';
const KEY = Buffer.alloc(32, 3).toString('base64');
process.env.KEYSTATIC_SESSION_SECRET = SECRET;

// Dynamic: the stubs above must be in place before the routes load lib/redis,
// and static imports are hoisted above them.
const listRoute = await import('@/app/api/dashboard/writings/route');
const noteRoute = await import('@/app/api/dashboard/writings/[id]/route');
const { signSession, SESSION_COOKIE } = await import('@/lib/auth/session');
const { getWriting, WRITINGS_MAX } = await import('@/lib/writings/store');
const { NextRequest } = await import('next/server');

let session = '';

beforeEach(async () => {
  fake.reset();
  setRedis(fake);
  process.env.WRITINGS_KEY = KEY;
  session = await signSession({ m: 'passkey', cid: 'x', ep: 0 }, SECRET);
});

afterEach(() => {
  delete process.env.WRITINGS_KEY;
  delete process.env.KEYSTATIC_ENROLL_TOKEN;
  setRedis(fake);
  mock.restoreAll();
});

type Call = {
  method?: string;
  body?: unknown;
  raw?: string;
  /** undefined: a current session; null: no cookie. */
  cookie?: string | null;
  /** null sends no Origin header. */
  origin?: string | null;
  contentType?: string;
  headers?: Record<string, string>;
};

function call(path: string, c: Call = {}) {
  const headers = new Headers({ host: 'localhost:3000', ...c.headers });
  const origin = c.origin === undefined ? SITE_URL : c.origin;
  if (origin) headers.set('origin', origin);
  const cookie = c.cookie === undefined ? session : c.cookie;
  if (cookie) headers.set('cookie', `${SESSION_COOKIE}=${cookie}`);
  const text = c.raw ?? (c.body === undefined ? undefined : JSON.stringify(c.body));
  if (text !== undefined) {
    headers.set('content-type', c.contentType ?? 'application/json');
    headers.set('content-length', String(Buffer.byteLength(text)));
  }
  return new NextRequest(`http://localhost:3000${path}`, {
    method: c.method ?? 'POST',
    headers,
    body: text,
  });
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });

const post = (c: Call = {}) =>
  listRoute.POST(
    call('/api/dashboard/writings', { body: { title: 't', body: 'b' }, ...c })
  );
const put = (id: string, c: Call = {}) =>
  noteRoute.PUT(
    call(`/api/dashboard/writings/${id}`, {
      method: 'PUT',
      body: { title: 'edited', body: 'new body' },
      ...c,
    }),
    params(id)
  );
const del = (id: string, c: Call = {}) =>
  noteRoute.DELETE(
    call(`/api/dashboard/writings/${id}`, { method: 'DELETE', ...c }),
    params(id)
  );

async function created(): Promise<string> {
  const res = await post();
  assert.equal(res.status, 201);
  const { id } = (await res.json()) as { id: string };
  return id;
}

test('happy path: POST 201, PUT 200, DELETE 204', async () => {
  const id = await created();
  assert.equal((await getWriting(id))?.title, 't');

  const updated = await put(id);
  assert.equal(updated.status, 200);
  assert.equal((await getWriting(id))?.body, 'new body');

  const deleted = await del(id);
  assert.equal(deleted.status, 204);
  assert.equal(await getWriting(id), null);
});

test('every route refuses a caller without a current session: 401', async () => {
  const id = await created();
  const forged = `${session.slice(0, -2)}xx`;
  const other = await signSession(
    { m: 'passkey', cid: 'x', ep: 0 },
    'another-secret-that-is-32-characters!!'
  );
  for (const cookie of [null, forged, other]) {
    const before = [...fake.strings.values()].join();
    for (const res of [
      await post({ cookie }),
      await put(id, { cookie }),
      await del(id, { cookie }),
    ]) {
      assert.equal(res.status, 401);
      assert.deepEqual(await res.json(), { error: 'unauthorized' });
    }
    assert.equal([...fake.strings.values()].join(), before, 'nothing written');
  }
  assert.ok(await getWriting(id));
});

test('the enroll token opens nothing here: 401', async () => {
  process.env.KEYSTATIC_ENROLL_TOKEN = 'enroll-token-value-for-the-test-123456';
  const res = await post({
    cookie: null,
    headers: { 'x-enroll-token': 'enroll-token-value-for-the-test-123456' },
  });
  assert.equal(res.status, 401);
  assert.equal(fake.strings.size, 0);
});

test('a cross-origin or origin-less write is refused: 403', async () => {
  const id = await created();
  const evil = `https://evil.${SITE_HOST}`;
  for (const origin of [evil, null]) {
    assert.equal((await post({ origin })).status, 403);
    assert.equal((await put(id, { origin })).status, 403);
    assert.equal((await del(id, { origin })).status, 403);
  }
  assert.equal((await getWriting(id))?.title, 't');
});

test('a body over 200000 bytes is refused: 413', async () => {
  const huge = JSON.stringify({ title: 't', body: 'x'.repeat(200_000) });
  assert.equal((await post({ raw: huge })).status, 413);
  const id = await created();
  assert.equal((await put(id, { raw: huge })).status, 413);
  assert.equal((await getWriting(id))?.body, 'b');
});

test('a body over the cap without a declared length is still 413', async () => {
  const huge = JSON.stringify({ title: 't', body: 'x'.repeat(200_000) });
  // A stream body sends no Content-Length; fetch needs `duplex` to send it.
  const init = {
    method: 'POST',
    headers: {
      origin: SITE_URL,
      cookie: `${SESSION_COOKIE}=${session}`,
      'content-type': 'application/json',
    },
    body: new Blob([huge]).stream(),
    duplex: 'half',
  };
  const req = new NextRequest(
    new Request('http://localhost:3000/api/dashboard/writings', init as RequestInit)
  );
  assert.equal(req.headers.get('content-length'), null);
  assert.equal((await listRoute.POST(req)).status, 413);
});

test('an invalid body is refused: 400, and nothing is stored', async () => {
  for (const c of [
    { raw: '{not json' },
    { body: { title: '', body: '' } },
    { body: { title: 'x'.repeat(201), body: '' } },
    { body: { title: 1, body: 'b' } },
    { body: [] },
  ] as Call[]) {
    assert.equal((await post(c)).status, 400, JSON.stringify(c));
  }
  assert.equal(fake.strings.size, 0);
});

test('a non-JSON content type is refused: 415', async () => {
  const res = await post({
    raw: JSON.stringify({ title: 't', body: '' }),
    contentType: 'text/plain',
  });
  assert.equal(res.status, 415);
});

test('a non-UUID id or a missing note is 404', async () => {
  for (const id of ['nope', '../x', '1', `${crypto.randomUUID()}x`]) {
    assert.equal((await put(id)).status, 404, id);
    assert.equal((await del(id)).status, 404, id);
  }
  const missing = crypto.randomUUID();
  assert.equal((await put(missing)).status, 404);
  assert.equal((await del(missing)).status, 404);
  assert.equal(fake.strings.size, 0);
});

test('no Redis or no key: 503 not configured', async () => {
  const id = await created();
  delete process.env.WRITINGS_KEY;
  for (const res of [await post(), await put(id), await del(id)]) {
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { error: 'not configured' });
  }
  process.env.WRITINGS_KEY = KEY;
  setRedis(null);
  for (const res of [await post(), await put(id), await del(id)]) {
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { error: 'not configured' });
  }
});

test('Redis failing mid-request: 503, the error never echoed', async () => {
  const errors = mock.method(console, 'error', () => {});
  // The session check reads the epoch first; fail only the store's count.
  mock.method(fake, 'zcard', async () => {
    throw new Error('secret upstream detail');
  });
  const res = await post();
  assert.equal(res.status, 503);
  assert.doesNotMatch(JSON.stringify(await res.json()), /secret upstream/);
  assert.doesNotMatch(
    errors.mock.calls.map((c) => String(c.arguments[0])).join(),
    /secret upstream/
  );
});

test('a full store refuses a new note: 409', async () => {
  const index = new Map<string, number>();
  for (let i = 0; i < WRITINGS_MAX; i++) index.set(`id-${i}`, i);
  fake.zsets.set('writings:index', index);
  const res = await post();
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: 'full' });
});

test('responses are never cached', async () => {
  const res = await post();
  assert.equal(res.headers.get('cache-control'), 'no-store');
});
