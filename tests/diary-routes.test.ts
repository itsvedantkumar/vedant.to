// The diary's API routes (app/api/diary/**), driven with real WebAuthn
// cryptography from a software authenticator and real diary crypto, against
// the in-memory Upstash fake (tests/helpers/fake-upstash.ts; the scripts it
// emulates are locked against redis-server in tests/integration/diary-store).
//
// Each test is one row of the abuse list in docs/diary.md: who calls what,
// and what stops them. Outside production the diary is http://diary.localhost,
// its own rpID; the production rows set VERCEL_ENV and use the real hosts.
import { afterEach, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { stub } from '@/tests/alias-hook.mjs';
import { limiter, resetLimiter } from '@/tests/fakes/ratelimit';
import { setR2 } from '@/tests/fakes/r2';
import { setRedis } from '@/tests/fakes/redis';
import { FakeRedis } from '@/tests/helpers/fake-upstash';
import {
  b64u,
  softAuthenticator,
  type Authenticator,
} from '@/tests/helpers/webauthn-authenticator';
import { DIARY_HOST, DIARY_URL, SITE_HOST, SITE_URL } from '@/lib/constants';
import {
  entryAad,
  generateRecoveryKeyPair,
  importDataKey,
  kekFromPrf,
  newDataKeyBytes,
  previewAad,
  seal,
  wrapForPasskey,
  wrapForRecovery,
} from '@/lib/diary/crypto.mjs';

const fake = new FakeRedis();
stub('@/lib/redis', '@/tests/fakes/redis');
stub('@/lib/r2', '@/tests/fakes/r2');
stub('@upstash/ratelimit', '@/tests/fakes/ratelimit');
setRedis(fake);

const SECRET = 'diary-routes-session-secret-32-chars!!';
const BACKUP_TOKEN = 'b'.repeat(64);
process.env.KEYSTATIC_SESSION_SECRET = SECRET;

// Dynamic, not static: the stubs above have to be in place before the routes
// and their imports load, and static imports are hoisted above them.
const optionsRoute = await import('@/app/api/diary/unlock/options/route');
const verifyRoute = await import('@/app/api/diary/unlock/verify/route');
const initRoute = await import('@/app/api/diary/init/route');
const keysRoute = await import('@/app/api/diary/keys/route');
const entriesRoute = await import('@/app/api/diary/entries/route');
const dayRoute = await import('@/app/api/diary/entries/[day]/route');
const lockRoute = await import('@/app/api/diary/lock/route');
const backupRoute = await import('@/app/api/diary/backup/route');
const cmsOptions = await import('@/app/api/auth/webauthn/authenticate/options/route');
const cmsVerify = await import('@/app/api/auth/webauthn/authenticate/verify/route');
const webauthnStore = await import('@/lib/webauthn/store');
const { requireAdmin } = await import('@/lib/auth/guard');
const { signSession } = await import('@/lib/auth/session');
const { credentialHash } = await import('@/lib/diary/crypto.mjs');
const diaryStore = await import('@/lib/diary/store');
const { NextRequest } = await import('next/server');

const cidOf = (a: Authenticator) => credentialHash(b64u(a.id));

fake.counterAdvances = webauthnStore.counterAdvances;

const r2Puts: { Bucket: string; Key: string; Body: string }[] = [];
setR2({
  async send(cmd: { input: { Bucket: string; Key: string; Body: string } }) {
    r2Puts.push(cmd.input);
    return {};
  },
});

beforeEach(() => {
  fake.reset();
  r2Puts.length = 0;
  resetLimiter();
});

afterEach(() => {
  delete process.env.VERCEL_ENV;
  delete process.env.DIARY_BACKUP_TOKEN;
  delete process.env.R2_BACKUP_BUCKET_NAME;
  mock.timers.reset();
  mock.restoreAll();
});

// --- callers --------------------------------------------------------------------

const DEV_HOST = 'diary.localhost:3000';
const DEV_ORIGIN = `http://${DEV_HOST}`;
const dev = softAuthenticator({ rpId: 'diary.localhost', origin: DEV_ORIGIN });

type Call = {
  method?: string;
  body?: unknown;
  /** Raw body text; overrides `body`. */
  raw?: string;
  cookies?: Record<string, string>;
  host?: string;
  /** null sends no Origin header. */
  origin?: string | null;
  contentType?: string | null;
  /** false sends no Content-Length header. */
  length?: boolean;
  headers?: Record<string, string>;
};

function call(path: string, c: Call = {}) {
  const host = c.host ?? DEV_HOST;
  const headers = new Headers({
    host,
    'x-vercel-forwarded-for': '203.0.113.7',
    ...c.headers,
  });
  const origin =
    c.origin === undefined ? (host === DIARY_HOST ? DIARY_URL : DEV_ORIGIN) : c.origin;
  if (origin) headers.set('origin', origin);
  const method =
    c.method ?? (c.body !== undefined || c.raw !== undefined ? 'POST' : 'GET');
  const text = c.raw ?? (c.body !== undefined ? JSON.stringify(c.body) : undefined);
  if (text !== undefined) {
    if (c.contentType !== null)
      headers.set('content-type', c.contentType ?? 'application/json');
    if (c.length !== false)
      headers.set('content-length', String(Buffer.byteLength(text)));
  }
  if (c.cookies) {
    headers.set(
      'cookie',
      Object.entries(c.cookies)
        .map(([k, v]) => `${k}=${v}`)
        .join('; ')
    );
  }
  const scheme = host === DIARY_HOST || host === SITE_HOST ? 'https' : 'http';
  return new NextRequest(`${scheme}://${host}${path}`, { method, headers, body: text });
}

const dayParams = (day: string) => ({ params: Promise.resolve({ day }) });

function setCookies(res: Response): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of res.headers.getSetCookie()) {
    const [pair] = line.split(';');
    const eq = pair.indexOf('=');
    out.set(pair.slice(0, eq), pair.slice(eq + 1));
  }
  return out;
}

/** Enrolls a passkey the way the CMS enroll flow stores one. */
async function enroll(a: Authenticator): Promise<void> {
  await webauthnStore.saveCredential({
    id: b64u(a.id),
    publicKey: b64u(a.cose),
    counter: a.counter,
    transports: ['internal'],
    deviceType: 'multiDevice',
    backedUp: true,
    label: 'test',
    createdAt: 1,
    lastUsedAt: null,
  });
}

type Started = { nonce: string; challenge: string };

async function unlockOptions(c: Call = {}): Promise<Started> {
  const res = await optionsRoute.POST(
    call('/api/diary/unlock/options', { body: {}, ...c })
  );
  assert.equal(res.status, 200, `options refused: ${res.status}`);
  const nonce = setCookies(res).get('diary_chal');
  assert.ok(nonce);
  return { nonce, challenge: ((await res.json()) as { challenge: string }).challenge };
}

function unlockVerify(response: unknown, nonce: string, c: Call = {}) {
  return verifyRoute.POST(
    call('/api/diary/unlock/verify', {
      body: response,
      cookies: { diary_chal: nonce },
      ...c,
    })
  );
}

/** A full unlock; returns the diary session cookie and the verify body. */
async function unlock(a: Authenticator, counter = 0) {
  const { nonce, challenge } = await unlockOptions();
  const res = await unlockVerify(dev.assertion(a, challenge, counter), nonce);
  assert.equal(res.status, 200, `unlock refused: ${res.status}`);
  const session = setCookies(res).get('diary_session');
  assert.ok(session, 'unlock set no diary session');
  return { session, res, body: (await res.json()) as Record<string, unknown> };
}

/** Enrolls `a`, unlocks with it and creates the diary, as the first visit does. */
async function setUp(a: Authenticator) {
  await enroll(a);
  const first = await unlock(a);
  const { session } = first;
  const raw = newDataKeyBytes();
  const cid = await cidOf(a);
  const wrap = await wrapForPasskey(
    await kekFromPrf(new Uint8Array(32).fill(7)),
    raw,
    cid
  );
  const { publicJwk } = await generateRecoveryKeyPair();
  const recovery = await wrapForRecovery(publicJwk, raw);
  const res = await initRoute.POST(
    call('/api/diary/init', {
      body: { wrap, recovery },
      cookies: { diary_session: session },
    })
  );
  assert.equal(res.status, 201);
  return {
    session,
    first: first.body,
    key: await importDataKey(raw),
    cid,
    wrap,
    recovery,
  };
}

async function entryBody(key: CryptoKey, day: string, text: string, base: number) {
  const body = await seal(key, JSON.stringify({ v: 1, doc: text }), entryAad(day));
  return { base, ...body, preview: await seal(key, text.slice(0, 20), previewAad(day)) };
}

function put(day: string, body: unknown, session: string, c: Call = {}) {
  return dayRoute.PUT(
    call(`/api/diary/entries/${day}`, {
      method: 'PUT',
      body,
      cookies: { diary_session: session },
      ...c,
    }),
    dayParams(day)
  );
}

// A request to every data route, carrying whatever credential `c` adds.
function everyDataRoute(c: Call) {
  const day = '2026-12-11';
  return [
    ['GET entries', () => entriesRoute.GET(call('/api/diary/entries', c))],
    ['GET day', () => dayRoute.GET(call(`/api/diary/entries/${day}`, c), dayParams(day))],
    [
      'PUT day',
      () =>
        dayRoute.PUT(
          call(`/api/diary/entries/${day}`, { method: 'PUT', body: {}, ...c }),
          dayParams(day)
        ),
    ],
    ['POST init', () => initRoute.POST(call('/api/diary/init', { body: {}, ...c }))],
    ['POST keys', () => keysRoute.POST(call('/api/diary/keys', { body: {}, ...c }))],
  ] as const;
}

// --- 1, 2: no diary session, no diary ---------------------------------------------

test('a stranger gets 401 from every data route and touches nothing', async () => {
  for (const [name, run] of everyDataRoute({})) {
    const res = await run();
    assert.equal(res.status, 401, name);
    assert.equal(res.headers.get('cache-control'), 'no-store', name);
  }
  assert.deepEqual(fake.calls, []);
});

test('a CMS session opens nothing on the diary, under either cookie name', async () => {
  const cms = await signSession({ m: 'passkey', cid: 'x', ep: 0 }, SECRET);
  const variants: Record<string, string>[] = [
    { ks_session: cms },
    { diary_session: cms },
  ];
  for (const cookies of variants) {
    for (const [name, run] of everyDataRoute({ cookies })) {
      assert.equal((await run()).status, 401, `${name} ${Object.keys(cookies)[0]}`);
    }
  }
});

// --- 3: a diary session never opens the CMS -----------------------------------------

test('a diary session opens nothing on the CMS', async () => {
  const device = dev.newAuthenticator(0);
  await enroll(device);
  const { session } = await unlock(device);
  const auth = await requireAdmin(
    call('/api/auth/status', { cookies: { ks_session: session } })
  );
  assert.equal(auth.ok, false);
  const viaDiaryName = await requireAdmin(
    call('/api/auth/status', { cookies: { diary_session: session } })
  );
  assert.equal(viaDiaryName.ok, false);
});

test('the diary unlock never sets the CMS session cookie', async () => {
  const device = dev.newAuthenticator(0);
  await enroll(device);
  const { res } = await unlock(device);
  assert.deepEqual([...setCookies(res).keys()].sort(), ['diary_chal', 'diary_session']);
});

// --- 4: assertions are pinned to their origin and their ceremony ----------------------

test('production: an assertion made on the site origin cannot unlock the diary', async () => {
  process.env.VERCEL_ENV = 'production';
  const device = softAuthenticator({
    rpId: SITE_HOST,
    origin: DIARY_URL,
  }).newAuthenticator(0);
  const prod = softAuthenticator({ rpId: SITE_HOST, origin: DIARY_URL });
  await enroll(device);
  const opts = { host: DIARY_HOST };

  const a = await unlockOptions(opts);
  const fromSite = prod.assertion(device, a.challenge, 0, SITE_URL);
  assert.equal((await unlockVerify(fromSite, a.nonce, opts)).status, 401);

  const b = await unlockOptions(opts);
  const res = await unlockVerify(prod.assertion(device, b.challenge, 0), b.nonce, opts);
  assert.equal(res.status, 200);
  assert.match(res.headers.getSetCookie().join('\n'), /diary_session=[^;]+;.*Secure/);
});

test('production: an assertion made on the diary origin cannot log into the CMS', async () => {
  process.env.VERCEL_ENV = 'production';
  const prod = softAuthenticator({ rpId: SITE_HOST, origin: DIARY_URL });
  const device = prod.newAuthenticator(0);
  await enroll(device);
  const start = await cmsOptions.POST(
    call('/api/auth/webauthn/authenticate/options', {
      body: {},
      host: SITE_HOST,
      origin: SITE_URL,
    })
  );
  const nonce = setCookies(start).get('ks_chal') ?? '';
  const { challenge } = (await start.json()) as { challenge: string };
  const res = await cmsVerify.POST(
    call('/api/auth/webauthn/authenticate/verify', {
      body: prod.assertion(device, challenge, 0),
      host: SITE_HOST,
      origin: SITE_URL,
      cookies: { ks_chal: nonce },
    })
  );
  assert.equal(res.status, 401);
});

test('a CMS challenge cannot unlock the diary, nor a diary challenge log into the CMS', async () => {
  const device = dev.newAuthenticator(0);
  await enroll(device);
  const cms = await cmsOptions.POST(
    call('/api/auth/webauthn/authenticate/options', {
      body: {},
      host: 'localhost:3000',
      origin: 'http://localhost:3000',
    })
  );
  const cmsNonce = setCookies(cms).get('ks_chal') ?? '';
  const { challenge } = (await cms.json()) as { challenge: string };
  const res = await unlockVerify(dev.assertion(device, challenge, 0), cmsNonce);
  assert.equal(res.status, 400);

  const diary = await unlockOptions();
  const cmsRes = await cmsVerify.POST(
    call('/api/auth/webauthn/authenticate/verify', {
      body: dev.assertion(device, diary.challenge, 0),
      host: 'localhost:3000',
      origin: 'http://localhost:3000',
      cookies: { ks_chal: diary.nonce },
    })
  );
  assert.equal(cmsRes.status, 400);
});

// --- 5, 7: cross-origin and form posts -------------------------------------------------

test('a cross-origin caller is refused, with or without a session', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  for (const origin of [SITE_URL, 'http://localhost:3000', 'https://evil.example']) {
    const opts = await optionsRoute.POST(
      call('/api/diary/unlock/options', { body: {}, origin })
    );
    assert.equal(opts.status, 403, origin);
    const res = await put(
      '2026-12-11',
      await entryBody(key, '2026-12-11', 'x', 0),
      session,
      {
        origin,
      }
    );
    assert.equal(res.status, 403, origin);
    const read = await entriesRoute.GET(
      call('/api/diary/entries', { cookies: { diary_session: session }, origin })
    );
    assert.equal(read.status, 403, origin);
  }
  // A same-origin GET carries no Origin header; it is allowed.
  const read = await entriesRoute.GET(
    call('/api/diary/entries', { cookies: { diary_session: session }, origin: null })
  );
  assert.equal(read.status, 200);
  // A write with no Origin is refused.
  const res = await put(
    '2026-12-11',
    await entryBody(key, '2026-12-11', 'x', 0),
    session,
    {
      origin: null,
    }
  );
  assert.equal(res.status, 403);
});

test('a form-encodable body is refused before it is read', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  const body = await entryBody(key, '2026-12-11', 'x', 0);
  for (const contentType of [
    'text/plain',
    'application/x-www-form-urlencoded',
    'text/plain; charset=application/json',
  ]) {
    assert.equal((await put('2026-12-11', body, session, { contentType })).status, 415);
  }
});

// --- 6: replay ------------------------------------------------------------------------

test('an unlock challenge works once', async () => {
  const device = dev.newAuthenticator(0);
  await enroll(device);
  const { nonce, challenge } = await unlockOptions();
  const assertion = dev.assertion(device, challenge, 0);
  assert.equal((await unlockVerify(assertion, nonce)).status, 200);
  assert.equal((await unlockVerify(assertion, nonce)).status, 400);
});

test('an unknown passkey or a bad signature does not unlock', async () => {
  const device = dev.newAuthenticator(0);
  await enroll(device);
  const stranger = dev.newAuthenticator(0);
  const a = await unlockOptions();
  assert.equal(
    (await unlockVerify(dev.assertion(stranger, a.challenge, 0), a.nonce)).status,
    401
  );
  const b = await unlockOptions();
  const forged = dev.assertion(device, b.challenge, 0);
  forged.response.signature = b64u(new Uint8Array(70));
  assert.equal((await unlockVerify(forged, b.nonce)).status, 401);
  assert.equal(
    (await unlockVerify(dev.assertion(device, 'x', 0), 'no-such-nonce')).status,
    400
  );
});

// --- 8, 9, 10: overwrites ---------------------------------------------------------------

test('a save from a stale revision is refused and the page is unchanged', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  const day = '2026-12-11';
  const first = await put(day, await entryBody(key, day, 'first', 0), session);
  assert.equal(first.status, 200);
  assert.equal(((await first.json()) as { n: number }).n, 1);

  const stale = await put(day, await entryBody(key, day, 'other tab', 0), session);
  assert.equal(stale.status, 409);
  assert.deepEqual(await stale.json(), { error: 'changed', n: 1 });

  const got = await dayRoute.GET(
    call(`/api/diary/entries/${day}`, { cookies: { diary_session: session } }),
    dayParams(day)
  );
  const entry = (await got.json()) as { n: number; ct: string };
  assert.equal(entry.n, 1);
});

test('the diary key cannot be replaced once it exists', async () => {
  const device = dev.newAuthenticator(0);
  const { session, wrap, recovery } = await setUp(device);
  const res = await initRoute.POST(
    call('/api/diary/init', {
      body: { wrap: { ...wrap, ct: 'Z'.repeat(64) }, recovery },
      cookies: { diary_session: session },
    })
  );
  assert.equal(res.status, 409);
  assert.deepEqual(await diaryStore.getKeyWrap(await cidOf(device)), wrap);
});

test('a passkey wrap is stored under the session credential and never replaced', async () => {
  const first = dev.newAuthenticator(0);
  const { wrap } = await setUp(first);
  const second = dev.newAuthenticator(0);
  await enroll(second);
  const { session, body } = await unlock(second);
  assert.equal(body.initialized, true);
  assert.equal(body.wrap, null);
  const secondCid = await cidOf(second);
  assert.equal(body.credential, secondCid);

  const newWrap = { ...wrap, ct: 'Y'.repeat(64) };
  const linked = await keysRoute.POST(
    call('/api/diary/keys', {
      body: { wrap: newWrap },
      cookies: { diary_session: session },
    })
  );
  assert.equal(linked.status, 201);
  assert.deepEqual(await diaryStore.getKeyWrap(secondCid), newWrap);
  // The first passkey's wrap is untouched.
  assert.deepEqual(await diaryStore.getKeyWrap(await cidOf(first)), wrap);

  const again = await keysRoute.POST(
    call('/api/diary/keys', { body: { wrap }, cookies: { diary_session: session } })
  );
  assert.equal(again.status, 409);
  assert.deepEqual(await diaryStore.getKeyWrap(secondCid), newWrap);
});

// --- 11, 12: sizes and names ---------------------------------------------------------

test('oversized, unsized and over-cap bodies are refused', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  const day = '2026-12-11';
  const big = { ...(await entryBody(key, day, 'x', 0)), ct: 'A'.repeat(2_000_000) };
  assert.equal((await put(day, big, session)).status, 413);
  assert.equal(
    (await put(day, await entryBody(key, day, 'x', 0), session, { length: false }))
      .status,
    411
  );
  const overCap = { ...(await entryBody(key, day, 'x', 0)), ct: 'A'.repeat(1_400_001) };
  assert.equal((await put(day, overCap, session)).status, 400);
  const notB64 = { ...(await entryBody(key, day, 'x', 0)), ct: 'not base64url!' };
  assert.equal((await put(day, notB64, session)).status, 400);
  assert.equal(fake.hashes.get('diary:body'), undefined);
});

test('a day must be a real calendar date', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  for (const day of ['../x', '2026-13-01', '2026-02-30', 'diary:keys', '2026-12-11x']) {
    assert.equal(
      (await put(day, await entryBody(key, '2026-12-11', 'x', 0), session)).status,
      400,
      day
    );
  }
});

// --- 13: the diary does not exist on the site ------------------------------------------

test('on the site host, every diary route is a 404', async () => {
  const c: Call = { host: SITE_HOST, origin: SITE_URL };
  for (const [name, run] of everyDataRoute(c))
    assert.equal((await run()).status, 404, name);
  for (const run of [
    () => optionsRoute.POST(call('/api/diary/unlock/options', { body: {}, ...c })),
    () => verifyRoute.POST(call('/api/diary/unlock/verify', { body: {}, ...c })),
    () => lockRoute.POST(call('/api/diary/lock', { body: {}, ...c })),
    () => backupRoute.POST(call('/api/diary/backup', { body: {}, ...c })),
  ]) {
    assert.equal((await run()).status, 404);
  }
  process.env.VERCEL_ENV = 'production';
  for (const [name, run] of everyDataRoute({ ...c, host: 'diary.localhost:3000' })) {
    assert.equal((await run()).status, 404, `production, dev host: ${name}`);
  }
});

// --- 17: nothing leaks through errors ---------------------------------------------------

test('a store failure answers 503 and logs neither the error nor the payload', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  const logged: unknown[] = [];
  mock.method(console, 'error', (...args: unknown[]) => logged.push(...args));
  mock.method(fake, 'eval', async () => {
    throw new Error('ERR script failed near zebracorn42');
  });
  const res = await put(
    '2026-12-11',
    await entryBody(key, '2026-12-11', 'zebracorn42', 0),
    session
  );
  assert.equal(res.status, 503);
  assert.doesNotMatch(await res.text(), /zebracorn42|script/);
  assert.doesNotMatch(logged.map(String).join('\n'), /zebracorn42|script failed/);
});

// --- 18: metering ------------------------------------------------------------------------

test('unlock attempts are metered per IP', async () => {
  const device = dev.newAuthenticator(0);
  await enroll(device);
  limiter.answer = (prefix) => ({ success: prefix !== 'diary-unlock' });
  const res = await optionsRoute.POST(call('/api/diary/unlock/options', { body: {} }));
  assert.equal(res.status, 429);
});

test('no passkeys enrolled answers 409 so the page can say so', async () => {
  const res = await optionsRoute.POST(call('/api/diary/unlock/options', { body: {} }));
  assert.equal(res.status, 409);
});

// --- 19: the backup trigger -------------------------------------------------------------

test('the backup needs its token before it reads anything, and returns no diary data', async () => {
  const device = dev.newAuthenticator(0);
  const { session, key } = await setUp(device);
  await put('2026-12-11', await entryBody(key, '2026-12-11', 'secret words', 0), session);
  process.env.DIARY_BACKUP_TOKEN = BACKUP_TOKEN;
  process.env.R2_BACKUP_BUCKET_NAME = 'backups-bucket';

  fake.calls.length = 0;
  for (const authorization of [
    undefined,
    'Bearer wrong',
    `Basic ${BACKUP_TOKEN}`,
    BACKUP_TOKEN,
  ]) {
    const res = await backupRoute.POST(
      call('/api/diary/backup', {
        method: 'POST',
        origin: null,
        headers: authorization ? { authorization } : {},
      })
    );
    assert.equal(res.status, 401, String(authorization));
  }
  assert.deepEqual(fake.calls, []);
  assert.equal(r2Puts.length, 0);

  const res = await backupRoute.POST(
    call('/api/diary/backup', {
      method: 'POST',
      origin: null,
      headers: { authorization: `Bearer ${BACKUP_TOKEN}` },
    })
  );
  assert.equal(res.status, 200);
  const out = (await res.json()) as Record<string, unknown>;
  assert.deepEqual(Object.keys(out).sort(), ['bytes', 'days', 'key']);
  assert.match(String(out.key), /^backups\/diary-\d{4}-\d{2}-\d{2}\.json$/);
  assert.equal(out.days, 1);
  assert.equal(r2Puts.length, 1);
  assert.equal(r2Puts[0].Bucket, 'backups-bucket');
  assert.doesNotMatch(r2Puts[0].Body, /secret words/);
  const backup = JSON.parse(r2Puts[0].Body);
  assert.deepEqual(Object.keys(backup.body['2026-12-11']).sort(), ['ct', 'iv', 'v']);
});

test('the backup answers 503 when it is not configured', async () => {
  const res = await backupRoute.POST(
    call('/api/diary/backup', {
      method: 'POST',
      headers: { authorization: `Bearer ${BACKUP_TOKEN}` },
    })
  );
  assert.equal(res.status, 503);
});

// --- 21: session lifetime ---------------------------------------------------------------

test('an old-epoch, tampered or expired session is refused', async () => {
  const device = dev.newAuthenticator(0);
  const { session } = await setUp(device);
  const read = (s: string) =>
    entriesRoute.GET(call('/api/diary/entries', { cookies: { diary_session: s } }));
  assert.equal((await read(session)).status, 200);
  assert.equal((await read(`${session.slice(0, -2)}xx`)).status, 401);

  mock.timers.enable({ apis: ['Date'], now: Date.now() + 31 * 60_000 });
  assert.equal((await read(session)).status, 401);
  mock.timers.reset();

  // A CMS logout or passkey removal bumps the shared epoch: the diary locks too.
  await webauthnStore.revokeSessions();
  assert.equal((await read(session)).status, 401);
});

test('a session is refreshed after five minutes of use, so activity keeps it alive', async () => {
  const device = dev.newAuthenticator(0);
  const { session } = await setUp(device);
  const read = (s: string) =>
    entriesRoute.GET(call('/api/diary/entries', { cookies: { diary_session: s } }));
  assert.equal(setCookies(await read(session)).get('diary_session'), undefined);

  mock.timers.enable({ apis: ['Date'], now: Date.now() + 6 * 60_000 });
  const refreshed = setCookies(await read(session)).get('diary_session');
  assert.ok(refreshed && refreshed !== session);
  // 33 minutes after the unlock the first cookie (30 min) is dead; the one
  // refreshed at minute 6 lives to minute 36.
  mock.timers.reset();
  mock.timers.enable({ apis: ['Date'], now: Date.now() + 33 * 60_000 });
  assert.equal((await read(session)).status, 401);
  assert.equal((await read(refreshed)).status, 200);
});

test('lock clears the diary cookie and leaves the session epoch alone', async () => {
  const device = dev.newAuthenticator(0);
  await enroll(device);
  await unlock(device);
  const epoch = await webauthnStore.getSessionEpoch();
  const res = await lockRoute.POST(call('/api/diary/lock', { body: {} }));
  assert.equal(res.status, 200);
  assert.match(res.headers.getSetCookie().join('\n'), /diary_session=; .*Max-Age=0/);
  assert.equal(await webauthnStore.getSessionEpoch(), epoch);
});

// --- the happy path --------------------------------------------------------------------

test('unlock, set up, save, list and read back a page', async () => {
  const device = dev.newAuthenticator(0);
  const { session, first, key, wrap, cid } = await setUp(device);
  assert.equal(first.initialized, false);
  assert.equal(first.wrap, null);
  assert.equal(first.credential, cid);

  // The next unlock finds the diary and this passkey's wrap.
  const again = await unlock(device);
  assert.equal(again.body.initialized, true);
  assert.deepEqual(again.body.wrap, wrap);

  const day = '2026-12-11';
  const saved = await put(day, await entryBody(key, day, 'hello', 0), session);
  assert.equal(saved.status, 200);
  const list = await entriesRoute.GET(
    call('/api/diary/entries', { cookies: { diary_session: session } })
  );
  const { days } = (await list.json()) as { days: { day: string; n: number }[] };
  assert.deepEqual(
    days.map((d) => [d.day, d.n]),
    [[day, 1]]
  );
  const got = await dayRoute.GET(
    call(`/api/diary/entries/${day}`, { cookies: { diary_session: session } }),
    dayParams(day)
  );
  assert.equal(got.status, 200);
  const missing = await dayRoute.GET(
    call('/api/diary/entries/2026-12-10', { cookies: { diary_session: session } }),
    dayParams('2026-12-10')
  );
  assert.equal(missing.status, 404);
});
