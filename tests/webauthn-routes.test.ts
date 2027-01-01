// The four WebAuthn ceremony routes, driven end to end with real cryptography,
// and the two routes that revoke the sessions they mint:
//
//   app/api/auth/webauthn/register/{options,verify}/route.ts
//   app/api/auth/webauthn/authenticate/{options,verify}/route.ts
//   app/api/auth/webauthn/credentials/route.ts, app/api/auth/logout/route.ts
//
// A software authenticator below (node:crypto, ES256) produces the attestation
// ('none') and assertion payloads a browser would, so @simplewebauthn/server
// verifies real signatures, real challenges, real rpID hashes and real counters.
// Nothing in the library is stubbed: every refusal asserted here is the route's
// or the store's own decision, made on an otherwise valid ceremony.
//
// The real lib/webauthn/store.ts runs too. Only the Upstash client under it
// (@/lib/redis) is replaced, by an in-memory fake that JSON round-trips values
// the way Upstash does and answers GETDEL atomically. The Lua scripts these
// routes reach are emulated: the signature-counter CAS with the store's own
// counterAdvances(), the metadata write and the credential removal by their
// documented contracts.
// tests/integration/redis-cas.test.ts locks them against the real scripts on
// redis-server. A real redis-server is not used here because this file runs in
// the default suite, including on the Vercel build, where redis-server does not
// exist.
//
// @upstash/ratelimit admits unless a test says otherwise (the enroll token's
// metering is tests/guard-meter.test.ts's subject), and next/server's after()
// records the task: the real one throws outside a Next request scope.
import { beforeEach, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import type {
  AuthenticationResponseJSON,
  RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { stub } from '@/tests/alias-hook.mjs';
import { clearOwnerCookie, OWNER_COOKIE, ownerCookie } from '@/lib/analytics';
import { ADMIN_HOST, ADMIN_URL, SITE_HOST, SITE_URL } from '@/lib/constants';
import { afterTasks } from '@/tests/fakes/next-server';
import { limiter, resetLimiter } from '@/tests/fakes/ratelimit';
import { setRedis } from '@/tests/fakes/redis';
import { FakeRedis } from '@/tests/helpers/fake-upstash';
import {
  b64u,
  softAuthenticator,
  type Authenticator,
} from '@/tests/helpers/webauthn-authenticator';

const fake = new FakeRedis();
stub('next/server', '@/tests/fakes/next-server');
stub('@/lib/redis', '@/tests/fakes/redis');
stub('@upstash/ratelimit', '@/tests/fakes/ratelimit');
setRedis(fake);

const SECRET = 'test-session-secret-at-least-32-chars!!';
const TOKEN = 'test-enroll-token-at-least-32-chars!!!!';
process.env.KEYSTATIC_SESSION_SECRET = SECRET;
process.env.KEYSTATIC_ENROLL_TOKEN = TOKEN;

// Dynamic, not static: the stubs above have to be in place before the routes
// and their imports load, and static imports are hoisted above them.
const regOptions = await import('@/app/api/auth/webauthn/register/options/route');
const regVerify = await import('@/app/api/auth/webauthn/register/verify/route');
const authOptions = await import('@/app/api/auth/webauthn/authenticate/options/route');
const authVerify = await import('@/app/api/auth/webauthn/authenticate/verify/route');
const credentials = await import('@/app/api/auth/webauthn/credentials/route');
const logoutRoute = await import('@/app/api/auth/logout/route');
const statusRoute = await import('@/app/api/auth/status/route');
const store = await import('@/lib/webauthn/store');
const { signSession, verifyOwnerMark, verifySession } =
  await import('@/lib/auth/session');
const { NextRequest } = await import('next/server');

fake.counterAdvances = store.counterAdvances;

beforeEach(() => {
  fake.reset();
  afterTasks.length = 0;
});

// --- software authenticator ----------------------------------------------------

// Outside production getRelyingParty pins rpID 'localhost' and these origins.
const RP_ID = 'localhost';
const ORIGIN = 'http://localhost:3000';
const { newAuthenticator, attest, assertion } = softAuthenticator({
  rpId: RP_ID,
  origin: ORIGIN,
});

// --- requests -------------------------------------------------------------------

type Caller = { token?: string; session?: string; nonce?: string };

function post(path: string, body: unknown, caller: Caller) {
  const headers = new Headers({ origin: ORIGIN, 'content-type': 'application/json' });
  if (caller.token !== undefined) headers.set('x-enroll-token', caller.token);
  const cookies: string[] = [];
  if (caller.nonce) cookies.push(`ks_chal=${caller.nonce}`);
  if (caller.session) cookies.push(`ks_session=${caller.session}`);
  if (cookies.length) headers.set('cookie', cookies.join('; '));
  return new NextRequest(`${ORIGIN}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

/** Cookie name → value for every Set-Cookie on the response. */
function setCookies(res: Response): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of res.headers.getSetCookie()) {
    const [pair] = line.split(';');
    const eq = pair.indexOf('=');
    out.set(pair.slice(0, eq), pair.slice(eq + 1));
  }
  return out;
}

type Started = { nonce: string; challenge: string };

async function started(res: Response): Promise<Started> {
  assert.equal(res.status, 200, `options refused: ${res.status}`);
  const nonce = setCookies(res).get('ks_chal');
  assert.ok(nonce, 'options set no challenge cookie');
  const { challenge } = (await res.json()) as { challenge: string };
  return { nonce, challenge };
}

function registerOptions(caller: Caller): Promise<Response> {
  return regOptions.POST(post('/api/auth/webauthn/register/options', {}, caller));
}

function registerVerify(response: RegistrationResponseJSON, caller: Caller) {
  return regVerify.POST(
    post('/api/auth/webauthn/register/verify', { response, label: 'test key' }, caller)
  );
}

async function loginOptions(): Promise<Started> {
  return started(
    await authOptions.POST(post('/api/auth/webauthn/authenticate/options', {}, {}))
  );
}

function loginVerify(response: AuthenticationResponseJSON, nonce: string) {
  return authVerify.POST(
    post('/api/auth/webauthn/authenticate/verify', response, { nonce })
  );
}

/** Full enrollment through both register routes with the enroll token. */
async function enroll(a: Authenticator): Promise<void> {
  const { nonce, challenge } = await started(await registerOptions({ token: TOKEN }));
  const res = await registerVerify(attest(a, challenge), { token: TOKEN, nonce });
  assert.equal(
    res.status,
    200,
    `enrollment refused: ${JSON.stringify(await res.json())}`
  );
}

/** Full login through both authenticate routes; returns the verify response. */
async function login(a: Authenticator, counter: number): Promise<Response> {
  const { nonce, challenge } = await loginOptions();
  return loginVerify(assertion(a, challenge, counter), nonce);
}

/** A privileged read: the device list, as the enroll page fetches it. */
function listDevices(session: string): Promise<Response> {
  return credentials.GET(
    new NextRequest(`${ORIGIN}/api/auth/webauthn/credentials`, {
      headers: { cookie: `ks_session=${session}` },
    })
  );
}

function removeDevice(a: Authenticator, session: string): Promise<Response> {
  return credentials.DELETE(
    new NextRequest(`${ORIGIN}/api/auth/webauthn/credentials?id=${b64u(a.id)}`, {
      method: 'DELETE',
      headers: { origin: ORIGIN, cookie: `ks_session=${session}` },
    })
  );
}

function logout(caller: Caller): Promise<Response> {
  return logoutRoute.POST(post('/api/auth/logout', {}, caller));
}

/** What the login and enroll pages read to decide whether a session is live. */
async function sessionActive(session: string): Promise<boolean> {
  const res = await statusRoute.GET(
    new NextRequest(`${ORIGIN}/api/auth/status`, {
      headers: { cookie: `ks_session=${session}` },
    })
  );
  return ((await res.json()) as { sessionActive: boolean }).sessionActive;
}

/** Logs in and returns the session cookie it set. */
async function sessionFrom(a: Authenticator, counter: number): Promise<string> {
  const res = await login(a, counter);
  assert.equal(res.status, 200, `login refused: ${res.status}`);
  const session = setCookies(res).get('ks_session');
  assert.ok(session, 'login set no session');
  return session;
}

// --- (1) challenges are single-use ------------------------------------------------

test('an authentication challenge completes one login and is refused the second time', async () => {
  const device = newAuthenticator(1);
  await enroll(device);

  const { nonce, challenge } = await loginOptions();
  const first = await loginVerify(assertion(device, challenge, 2), nonce);
  assert.equal(first.status, 200);
  assert.ok(setCookies(first).get('ks_session'), 'first login set no session');

  // A fresh, correctly signed assertion over the same challenge, with an
  // advancing counter: only the burned challenge stands in its way.
  const replay = await loginVerify(assertion(device, challenge, 3), nonce);
  assert.equal(replay.status, 400);
  assert.ok(!setCookies(replay).get('ks_session'), 'replay was given a session');
});

test('a registration challenge enrolls one device and is refused the second time', async () => {
  const { nonce, challenge } = await started(await registerOptions({ token: TOKEN }));
  const first = await registerVerify(attest(newAuthenticator(0), challenge), {
    token: TOKEN,
    nonce,
  });
  assert.equal(first.status, 200);

  const second = await registerVerify(attest(newAuthenticator(0), challenge), {
    token: TOKEN,
    nonce,
  });
  assert.equal(second.status, 400);
  assert.equal(await store.countCredentials(), 1);
});

// --- (2) a challenge only completes its own ceremony --------------------------------

test('a registration challenge cannot complete a login', async () => {
  const device = newAuthenticator(1);
  await enroll(device);

  // Signed over the registration challenge, valid in every other respect.
  const { nonce, challenge } = await started(await registerOptions({ token: TOKEN }));
  const res = await loginVerify(assertion(device, challenge, 2), nonce);
  assert.equal(res.status, 400);
  assert.ok(
    !setCookies(res).get('ks_session'),
    'cross-ceremony login was given a session'
  );
});

test('an authentication challenge cannot complete a registration', async () => {
  await enroll(newAuthenticator(0));

  // Attested over the login challenge, with the token, valid in every other respect.
  const { nonce, challenge } = await loginOptions();
  const res = await registerVerify(attest(newAuthenticator(0), challenge), {
    token: TOKEN,
    nonce,
  });
  assert.equal(res.status, 400);
  assert.equal(await store.countCredentials(), 1);
});

// --- (3) suspension ------------------------------------------------------------------

test('a suspended credential is refused even with a valid assertion', async () => {
  const device = newAuthenticator(1);
  await enroll(device);
  await store.suspendCredential(b64u(device.id));

  const res = await login(device, 2);
  assert.equal(res.status, 401);
  assert.ok(
    !setCookies(res).get('ks_session'),
    'suspended credential was given a session'
  );
});

// --- (4) clone detection -----------------------------------------------------------

test('a signature counter that fails to advance suspends the credential', async () => {
  const device = newAuthenticator(5);
  await enroll(device);

  assert.equal((await login(device, 6)).status, 200);

  // The same counter again: a second copy of the key is in use.
  const cloned = await login(device, 6);
  assert.equal(cloned.status, 403);
  assert.deepEqual(await cloned.json(), { error: 'credential suspended' });
  assert.ok(
    !setCookies(cloned).get('ks_session'),
    'regressed counter was given a session'
  );
  assert.equal((await store.getCredential(b64u(device.id)))?.suspended, true);

  // Suspension sticks: a later, advancing counter is still refused.
  const after = await login(device, 50);
  assert.equal(after.status, 401);
  assert.ok(!setCookies(after).get('ks_session'));
});

// --- (5) enrollment needs a passkey session or the token ----------------------------

// One passkey is enrolled first, so the first-passkey policy (token only) cannot
// be what refuses these: a session would be allowed to enroll here.
const NO_CREDENTIAL: [string, Caller][] = [
  ['no credential at all', {}],
  ['a wrong enroll token', { token: 'not-the-token' }],
  [
    'a passkey session signed with another secret',
    {
      session: await signSession({ m: 'passkey' }, 'another-secret-at-least-32-chars!!'),
    },
  ],
];

for (const [name, caller] of NO_CREDENTIAL) {
  test(`register/options refuses ${name}`, async () => {
    await enroll(newAuthenticator(0));
    const challenges = () =>
      [...fake.strings.keys()].filter((k) => k.startsWith('ks:wa:chal:'));
    const stored = challenges();

    const res = await registerOptions(caller);
    assert.equal(res.status, 401);
    assert.ok(!setCookies(res).has('ks_chal'), 'refused caller was given a challenge');
    assert.deepEqual(
      challenges(),
      stored,
      'refused caller left a challenge in the store'
    );
  });

  test(`register/verify refuses ${name}`, async () => {
    await enroll(newAuthenticator(0));

    // The challenge is real (issued to the token holder); the verify call is not.
    const { nonce, challenge } = await started(await registerOptions({ token: TOKEN }));
    const res = await registerVerify(attest(newAuthenticator(0), challenge), {
      ...caller,
      nonce,
    });
    assert.equal(res.status, 401);
    assert.equal(await store.countCredentials(), 1);
  });
}

// The control for the session row above: the same call with a session minted
// by a real login is accepted, so the refusal is about the credential.
test('register/options accepts a passkey session from a real login', async () => {
  const device = newAuthenticator(1);
  await enroll(device);
  const session = setCookies(await login(device, 2)).get('ks_session');
  assert.ok(session);

  await started(await registerOptions({ session }));
});

// --- (6) the token never mints a session ---------------------------------------------

test('enrolling with only the token sets no session cookie at either step', async () => {
  for (const existing of [0, 1]) {
    fake.reset();
    if (existing) await enroll(newAuthenticator(0));

    const options = await registerOptions({ token: TOKEN });
    assert.equal(options.status, 200);
    assert.deepEqual(
      [...setCookies(options).keys()],
      ['ks_chal'],
      `options, ${existing} enrolled`
    );

    const { nonce, challenge } = await started(options);
    const verify = await registerVerify(attest(newAuthenticator(0), challenge), {
      token: TOKEN,
      nonce,
    });
    assert.equal(verify.status, 200);
    assert.deepEqual(
      [...setCookies(verify).keys()],
      ['ks_chal'],
      `verify, ${existing} enrolled`
    );
    assert.equal(
      setCookies(verify).get('ks_chal'),
      '',
      'verify did not clear the challenge'
    );
  }
});

// --- (7) revocation: logout and passkey removal end every session -------------------

test('a session from a real login opens a privileged route', async () => {
  const device = newAuthenticator(1);
  await enroll(device);
  const session = await sessionFrom(device, 2);

  assert.equal((await listDevices(session)).status, 200);
});

test('a session minted before logout is refused after it; a fresh login works', async () => {
  const device = newAuthenticator(1);
  await enroll(device);
  const session = await sessionFrom(device, 2);
  assert.equal(await sessionActive(session), true);

  const out = await logout({ session });
  assert.equal(out.status, 200);
  assert.equal(setCookies(out).get('ks_session'), '', 'logout did not clear the cookie');
  assert.ok(
    out.headers.getSetCookie().includes(clearOwnerCookie()),
    'logout left the owner mark'
  );

  // The same cookie, replayed from wherever it was copied to.
  assert.equal(await sessionActive(session), false);
  assert.equal((await listDevices(session)).status, 401);
  assert.equal((await registerOptions({ session })).status, 401);

  const fresh = await sessionFrom(device, 3);
  assert.equal((await listDevices(fresh)).status, 200);
});

test('a session minted before a passkey removal is refused after it', async () => {
  const kept = newAuthenticator(1);
  const lost = newAuthenticator(1);
  await enroll(kept);
  await enroll(lost);
  const session = await sessionFrom(kept, 2);

  const removed = await removeDevice(lost, session);
  assert.equal(removed.status, 200);
  assert.equal(
    setCookies(removed).get('ks_session'),
    '',
    'removal left the caller a dead cookie'
  );

  assert.equal((await listDevices(session)).status, 401);

  const fresh = await sessionFrom(kept, 3);
  assert.equal((await listDevices(fresh)).status, 200);
});

test('a revocation or removal that lands during an enrollment wins: nothing is saved', async (t) => {
  for (const [name, revoke] of [
    ['sign-out', () => store.revokeSessions()],
    ['removal of the last passkey', (id: string) => store.removeCredential(id, true)],
  ] as const) {
    fake.reset();
    const device = newAuthenticator(1);
    await enroll(device);
    const session = await sessionFrom(device, 2);
    const { nonce, challenge } = await started(await registerOptions({ session }));

    const before = await store.countCredentials();
    // The last read before the save, after the session was accepted.
    const read = fake.sismember.bind(fake);
    const paused = t.mock.method(fake, 'sismember', async (key: string, id: string) => {
      const member = await read(key, id);
      await revoke(b64u(device.id));
      return member;
    });
    const res = await registerVerify(attest(newAuthenticator(0), challenge), {
      session,
      nonce,
    });
    paused.mock.restore();
    assert.equal(res.status, 401, name);
    assert.ok((await store.countCredentials()) <= before, `${name}: a passkey was saved`);
    assert.equal(afterTasks.length, 1, `${name}: only the first enrollment is announced`);
    afterTasks.length = 0;
  }
});

test('the enroll token still enrolls when a revocation lands during it', async (t) => {
  const { nonce, challenge } = await started(await registerOptions({ token: TOKEN }));
  const read = fake.sismember.bind(fake);
  t.mock.method(fake, 'sismember', async (key: string, id: string) => {
    await store.revokeSessions();
    return read(key, id);
  });
  const res = await registerVerify(attest(newAuthenticator(0), challenge), {
    token: TOKEN,
    nonce,
  });
  assert.equal(res.status, 200);
  assert.equal(await store.countCredentials(), 1);
});

// --- one limit on a credential id, from enrollment to removal ----------------------

/** A device whose credential id has `bytes` bytes; WebAuthn allows 1023. */
const withIdOf = (bytes: number): Authenticator => ({
  ...newAuthenticator(1),
  id: new Uint8Array(randomBytes(bytes)),
});

test('a passkey with the longest id WebAuthn allows signs in and can be removed', async () => {
  const kept = newAuthenticator(1);
  const long = withIdOf(1023);
  await enroll(kept);
  await enroll(long);
  const session = await sessionFrom(long, 2);
  assert.equal((await removeDevice(long, session)).status, 200);
  assert.equal(await store.getCredential(b64u(long.id)), null);
});

test('a passkey whose id could not be removed is never saved', async () => {
  const long = withIdOf(1024);
  const short = b64u(newAuthenticator(1).id);
  for (const [name, named] of [
    ['named as it is', {}],
    // The posted id is short; the one inside the attestation is what is saved.
    ['named otherwise', { id: short, rawId: short }],
  ] as const) {
    const { nonce, challenge } = await started(await registerOptions({ token: TOKEN }));
    const res = await registerVerify(
      { ...attest(long, challenge), ...named },
      { token: TOKEN, nonce }
    );
    assert.equal(res.status, 400, name);
    assert.equal(await store.countCredentials(), 0, name);
  }
});

// Logout must not be a way for anyone who can send an Origin header to end the
// owner's session: only a current session revokes.
test('a logout without a current session revokes nothing', async () => {
  const device = newAuthenticator(1);
  await enroll(device);
  const session = await sessionFrom(device, 2);

  for (const caller of NO_CREDENTIAL.map(([, c]) => c)) {
    const out = await logout(caller);
    assert.equal(out.status, 200);
    // The browser that asked is signed out all the same, and is no longer "you".
    assert.deepEqual(out.headers.getSetCookie().slice(0, 2), [
      setCookieOf(out, 'ks_session'),
      clearOwnerCookie(),
    ]);
  }
  assert.equal((await listDevices(session)).status, 200);
});

/** Sign-out as the admin page sends it in production, where Redis is required. */
function logoutInProduction(session: string): Promise<Response> {
  return withEnv({ NODE_ENV: 'production', VERCEL_ENV: 'production' }, () =>
    logoutRoute.POST(
      new NextRequest(`${ADMIN_URL}/api/auth/logout`, {
        method: 'POST',
        headers: {
          origin: ADMIN_URL,
          host: ADMIN_HOST,
          'content-type': 'application/json',
          cookie: `ks_session=${session}`,
        },
        body: '{}',
      })
    )
  );
}

test('a sign-out that could not revoke keeps the session, so the retry revokes it', async (t) => {
  // The session's standing cannot be read, or the epoch cannot be written.
  for (const command of ['get', 'incr'] as const) {
    fake.reset();
    const device = newAuthenticator(1);
    await enroll(device);
    const session = await sessionFrom(device, 2);
    const down = t.mock.method(fake, command, async () => {
      throw new Error('redis down');
    });
    const failed = await logoutInProduction(session);
    down.mock.restore();
    assert.equal(failed.status, 503, command);
    assert.equal(setCookies(failed).has('ks_session'), false, command);
    assert.ok(failed.headers.getSetCookie().includes(clearOwnerCookie()), command);

    const retry = await logoutInProduction(session);
    assert.equal(retry.status, 200, command);
    assert.equal(setCookies(retry).get('ks_session'), '', command);
    assert.equal(await sessionActive(session), false, `${command}: not revoked`);
  }
});

test('sign-out and passkey removal end the editor’s GitHub sign-in in this browser', async () => {
  const kept = newAuthenticator(1);
  const lost = newAuthenticator(1);
  await enroll(kept);
  await enroll(lost);
  const removed = await removeDevice(lost, await sessionFrom(kept, 2));
  const out = await logout({ session: await sessionFrom(kept, 3) });
  for (const [name, res] of [
    ['removal', removed],
    ['sign-out', out],
  ] as const) {
    assert.equal(res.status, 200, name);
    for (const cookie of ['keystatic-gh-access-token', 'keystatic-gh-refresh-token']) {
      const line = setCookieOf(res, cookie) ?? '';
      assert.match(line, /^[^=]+=; /, `${name}: ${cookie} kept`);
      assert.match(line, /; Path=\/; Max-Age=0; SameSite=Lax/, `${name}: ${cookie}`);
    }
  }
});

/** The whole Set-Cookie line `res` sent for cookie `name`. */
function setCookieOf(res: Response, name: string): string | undefined {
  return res.headers.getSetCookie().find((line) => line.startsWith(`${name}=`));
}

// --- (8) the owner mark: set on the admin host's sign-in, nowhere else ------------

/** Env vars as `vars` while `fn` runs, then as they were. */
async function withEnv<T>(
  vars: Record<string, string | undefined>,
  fn: () => Promise<T>
): Promise<T> {
  const original: Record<string, string | undefined> = {};
  for (const key of Object.keys(vars)) original[key] = process.env[key];
  const put = (entries: [string, string | undefined][]) => {
    for (const [key, value] of entries) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  try {
    put(Object.entries(vars));
    return await fn();
  } finally {
    put(Object.entries(original));
  }
}

/**
 * A full login as the browser at `origin` would make it, with `host` as the
 * request's Host header. `rpId` is the relying party that environment pins.
 */
async function loginFrom(
  device: Authenticator,
  counter: number,
  at: { origin: string; host: string; rpId: string; ip?: string }
): Promise<Response> {
  const req = (path: string, body: unknown, nonce?: string) => {
    const headers = new Headers({
      origin: at.origin,
      host: at.host,
      'content-type': 'application/json',
    });
    if (nonce) headers.set('cookie', `ks_chal=${nonce}`);
    if (at.ip) headers.set('x-vercel-forwarded-for', at.ip);
    return new NextRequest(`${at.origin}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
  };
  const { nonce, challenge } = await started(
    await authOptions.POST(req('/api/auth/webauthn/authenticate/options', {}))
  );
  const signer = softAuthenticator({ rpId: at.rpId, origin: at.origin });
  return authVerify.POST(
    req(
      '/api/auth/webauthn/authenticate/verify',
      signer.assertion(device, challenge, counter),
      nonce
    )
  );
}

test('a sign-in on the admin host in production marks the browser as the owner', async () => {
  const device = newAuthenticator(1);
  await enroll(device);

  const res = await withEnv({ NODE_ENV: 'production', VERCEL_ENV: 'production' }, () =>
    loginFrom(device, 2, { origin: ADMIN_URL, host: ADMIN_HOST, rpId: SITE_HOST })
  );
  assert.equal(res.status, 200, `login refused: ${res.status}`);
  assert.ok(setCookies(res).get('ks_session'), 'login set no session');
  const mark = setCookies(res).get(OWNER_COOKIE);
  assert.equal(
    await verifyOwnerMark(mark, SECRET),
    true,
    'admin sign-in set no owner mark'
  );
  // A mark opens nothing a session does.
  assert.equal(await verifySession(mark, SECRET), null);
  assert.equal(setCookieOf(res, OWNER_COOKIE), ownerCookie(mark ?? ''));
});

test('a sign-in anywhere else sets no owner cookie', async () => {
  const device = newAuthenticator(1);
  await enroll(device);

  // Production, but the request did not come in on the admin host.
  const otherHost = await withEnv(
    { NODE_ENV: 'production', VERCEL_ENV: 'production' },
    () => loginFrom(device, 2, { origin: ADMIN_URL, host: SITE_HOST, rpId: SITE_HOST })
  );
  // A preview deployment, even when the Host header names the admin host.
  const preview = await withEnv({ NODE_ENV: 'production', VERCEL_ENV: 'preview' }, () =>
    loginFrom(device, 3, { origin: SITE_URL, host: ADMIN_HOST, rpId: SITE_HOST })
  );
  // Local development, same.
  const local = await loginFrom(device, 4, {
    origin: ORIGIN,
    host: ADMIN_HOST,
    rpId: RP_ID,
  });

  for (const [name, res] of [
    ['production, other host', otherHost],
    ['preview', preview],
    ['local', local],
  ] as const) {
    assert.equal(res.status, 200, `${name}: login refused: ${res.status}`);
    assert.ok(setCookies(res).get('ks_session'), `${name}: login set no session`);
    assert.equal(setCookies(res).has(OWNER_COOKIE), false, `${name}: owner cookie set`);
  }
});

const OWNER_IP = '1.1.1.60';

/** The owner addresses written to Redis, with their expiry, while `set` is watched. */
const ownerWrites = (set: { mock: { calls: { arguments: unknown[] }[] } }) =>
  set.mock.calls
    .filter((c) => String(c.arguments[0]).startsWith('visitors:owner-line:'))
    .map((c) => [c.arguments[0], c.arguments[2]]);

test('a sign-in on the admin host in production records the address the platform saw', async (t) => {
  const device = newAuthenticator(1);
  await enroll(device);
  const set = t.mock.method(fake, 'set');

  const res = await withEnv({ NODE_ENV: 'production', VERCEL_ENV: 'production' }, () =>
    loginFrom(device, 2, {
      origin: ADMIN_URL,
      host: ADMIN_HOST,
      rpId: SITE_HOST,
      ip: OWNER_IP,
    })
  );
  assert.equal(res.status, 200, `login refused: ${res.status}`);
  assert.deepEqual(ownerWrites(set), [
    [`visitors:owner-line:${OWNER_IP}`, { ex: 7 * 86_400 }],
  ]);
});

test('a sign-in anywhere else, or a refused one, records no owner address', async (t) => {
  const device = newAuthenticator(1);
  await enroll(device);
  const set = t.mock.method(fake, 'set');

  const at = { origin: ADMIN_URL, host: SITE_HOST, rpId: SITE_HOST, ip: OWNER_IP };
  await withEnv({ NODE_ENV: 'production', VERCEL_ENV: 'production' }, () =>
    loginFrom(device, 2, at)
  );
  await withEnv({ NODE_ENV: 'production', VERCEL_ENV: 'preview' }, () =>
    loginFrom(device, 3, { ...at, origin: SITE_URL, host: ADMIN_HOST })
  );
  await loginFrom(device, 4, { ...at, origin: ORIGIN, host: ADMIN_HOST, rpId: RP_ID });
  // A counter that does not advance: refused on the admin host.
  const refused = await withEnv(
    { NODE_ENV: 'production', VERCEL_ENV: 'production' },
    () => loginFrom(device, 4, { ...at, host: ADMIN_HOST })
  );
  assert.notEqual(refused.status, 200);
  assert.deepEqual(ownerWrites(set), []);
});

test('Redis failing to record the owner’s address does not stop the sign-in', async (t) => {
  const device = newAuthenticator(1);
  await enroll(device);
  const original = fake.set.bind(fake);
  t.mock.method(
    fake,
    'set',
    async (key: string, value: never, opts?: { ex?: number }) => {
      if (key.startsWith('visitors:owner-line:')) throw new Error('redis down');
      return original(key, value, opts);
    }
  );
  const errors: string[] = [];
  t.mock.method(console, 'error', (line: string) => errors.push(line));

  const res = await withEnv({ NODE_ENV: 'production', VERCEL_ENV: 'production' }, () =>
    loginFrom(device, 2, {
      origin: ADMIN_URL,
      host: ADMIN_HOST,
      rpId: SITE_HOST,
      ip: OWNER_IP,
    })
  );
  assert.equal(res.status, 200, `login refused: ${res.status}`);
  assert.ok(setCookies(res).get('ks_session'), 'login set no session');
  assert.deepEqual(errors, ['analytics: owner address not recorded (Error)']);
});

test(
  'a Redis that never answers holds the sign-in for at most a second',
  { timeout: 5_000 },
  async (t) => {
    const device = newAuthenticator(1);
    await enroll(device);
    const original = fake.set.bind(fake);
    t.mock.method(
      fake,
      'set',
      async (key: string, value: never, opts?: { ex?: number }) =>
        key.startsWith('visitors:owner-line:')
          ? new Promise<never>(() => {})
          : original(key, value, opts)
    );
    const errors: string[] = [];
    t.mock.method(console, 'error', (line: string) => errors.push(line));

    const started = performance.now();
    const res = await withEnv({ NODE_ENV: 'production', VERCEL_ENV: 'production' }, () =>
      loginFrom(device, 2, {
        origin: ADMIN_URL,
        host: ADMIN_HOST,
        rpId: SITE_HOST,
        ip: OWNER_IP,
      })
    );
    const took = performance.now() - started;
    assert.ok(took < 2_000, `sign-in took ${Math.round(took)} ms`);
    assert.equal(res.status, 200, `login refused: ${res.status}`);
    assert.ok(setCookies(res).get('ks_session'), 'login set no session');
    assert.deepEqual(errors, ['analytics: owner address not recorded (timeout)']);
  }
);

test('a refused sign-in on the admin host sets no owner cookie', async () => {
  const device = newAuthenticator(1);
  await enroll(device);
  await sessionFrom(device, 5);

  // A counter that does not advance: a valid signature the store refuses.
  const res = await withEnv({ NODE_ENV: 'production', VERCEL_ENV: 'production' }, () =>
    loginFrom(device, 5, { origin: ADMIN_URL, host: ADMIN_HOST, rpId: SITE_HOST })
  );
  assert.notEqual(res.status, 200);
  assert.equal(setCookies(res).has(OWNER_COOKIE), false);
});

// --- (9) the verify routes: one budget per address, spent before the challenge ------

const VERIFY_IP = '203.0.113.7';

/** Both verify routes, called from one address with a body their schemas accept. */
const VERIFY_ROUTES = [
  {
    name: 'authenticate/verify',
    prefix: 'keystatic:wa-verify',
    kind: 'auth',
    call: (nonce: string) =>
      authVerify.POST(
        fromAddress(
          '/api/auth/webauthn/authenticate/verify',
          assertion(newAuthenticator(1), 'x', 2),
          nonce
        )
      ),
  },
  {
    name: 'register/verify',
    prefix: 'keystatic:enroll-verify',
    kind: 'reg',
    call: (nonce: string) =>
      regVerify.POST(
        fromAddress(
          '/api/auth/webauthn/register/verify',
          { response: attest(newAuthenticator(0), 'x'), label: 'test key' },
          nonce
        )
      ),
  },
] as const;

function fromAddress(path: string, body: unknown, nonce: string) {
  const req = post(path, body, { nonce });
  req.headers.set('x-vercel-forwarded-for', VERIFY_IP);
  return req;
}

for (const { name, prefix, kind, call } of VERIFY_ROUTES) {
  test(`${name}: an address over its budget is refused before the challenge is spent`, async (t) => {
    t.after(resetLimiter);
    const nonce = store.newNonce();
    await store.putChallenge(nonce, { kind, challenge: 'y', ip: VERIFY_IP });
    fake.calls.length = 0;
    const asked: [string, string][] = [];
    limiter.answer = (bucket, id) => {
      asked.push([bucket, id]);
      return { success: false };
    };

    const res = await call(nonce);
    assert.equal(res.status, 429);
    assert.deepEqual(await res.json(), { error: 'too many attempts' });
    // The address's own bucket, and no other: strangers cannot spend the owner's.
    assert.deepEqual(asked, [[prefix, VERIFY_IP]]);
    assert.deepEqual(fake.calls, []);
    assert.ok(fake.strings.has(`ks:wa:chal:${nonce}`), 'the challenge was spent');
  });

  test(`${name}: a limiter that cannot answer is a 503, and nothing is spent`, async (t) => {
    t.after(resetLimiter);
    limiter.answer = () => {
      throw new Error('upstash unreachable');
    };
    assert.equal((await call(store.newNonce())).status, 503);
    assert.deepEqual(fake.calls, []);
  });

  test(`${name}: a cookie no options route could have set never reaches the store`, async () => {
    const before = limiter.calls;
    const real = store.newNonce();
    for (const nonce of [
      'x',
      real.slice(1),
      `${real}0`,
      real.toUpperCase().replace(/^./, 'G'),
      crypto.randomUUID(),
    ]) {
      assert.equal((await call(nonce)).status, 400, nonce);
    }
    assert.deepEqual(fake.calls, []);
    assert.equal(limiter.calls, before);
  });
}

test('both verify routes stop reading a body that is too long', async () => {
  for (const { name, path, route } of [
    {
      name: 'authenticate/verify',
      path: '/api/auth/webauthn/authenticate/verify',
      route: authVerify,
    },
    {
      name: 'register/verify',
      path: '/api/auth/webauthn/register/verify',
      route: regVerify,
    },
  ]) {
    const before = limiter.calls;
    const res = await route.POST(
      post(path, { padding: 'x'.repeat(200_001) }, { nonce: store.newNonce() })
    );
    assert.equal(res.status, 413, name);
    assert.deepEqual(fake.calls, [], name);
    assert.equal(limiter.calls, before, name);
  }
});

// --- (10) changing the passkeys through a session needs a recent sign-in ------------

const STALE_SECONDS = 5 * 60 + 1;

/** A session under the current epoch whose sign-in was `seconds` ago. */
async function sessionAged(t: TestContext, seconds: number): Promise<string> {
  const ep = await store.getSessionEpoch();
  const at = Date.now() - seconds * 1000;
  const clock = t.mock.method(Date, 'now', () => at);
  try {
    return await signSession({ m: 'passkey', ep }, SECRET);
  } finally {
    clock.mock.restore();
  }
}

async function assertSignInAgain(res: Response, step: string): Promise<void> {
  assert.equal(res.status, 401, step);
  assert.match(((await res.json()) as { error: string }).error, /sign in again/, step);
}

test('an older session cannot add a passkey, at either step', async (t) => {
  await enroll(newAuthenticator(0));
  const stale = await sessionAged(t, STALE_SECONDS);
  await assertSignInAgain(await registerOptions({ session: stale }), 'options');

  const fresh = await sessionAged(t, 60);
  const { nonce, challenge } = await started(await registerOptions({ session: fresh }));
  await assertSignInAgain(
    await registerVerify(attest(newAuthenticator(0), challenge), {
      session: stale,
      nonce,
    }),
    'verify'
  );
  assert.equal(await store.countCredentials(), 1);
});

test('an older session cannot remove a passkey, but still lists them', async (t) => {
  const device = newAuthenticator(0);
  await enroll(device);
  await enroll(newAuthenticator(0));
  const stale = await sessionAged(t, STALE_SECONDS);

  await assertSignInAgain(await removeDevice(device, stale), 'remove');
  assert.equal(await store.countCredentials(), 2);
  assert.equal(await store.getSessionEpoch(), 0);
  assert.equal((await listDevices(stale)).status, 200);
});

test('a recent sign-in adds and removes passkeys', async (t) => {
  const device = newAuthenticator(0);
  const added = newAuthenticator(0);
  await enroll(device);
  const session = await sessionAged(t, 4 * 60);

  const { nonce, challenge } = await started(await registerOptions({ session }));
  assert.equal(
    (await registerVerify(attest(added, challenge), { session, nonce })).status,
    200
  );
  assert.equal((await removeDevice(added, session)).status, 200);
});

test('the enroll token works from a browser that holds an older session', async (t) => {
  await enroll(newAuthenticator(0));
  const caller = { token: TOKEN, session: await sessionAged(t, STALE_SECONDS) };
  const { nonce, challenge } = await started(await registerOptions(caller));
  const res = await registerVerify(attest(newAuthenticator(0), challenge), {
    ...caller,
    nonce,
  });
  assert.equal(res.status, 200);
});

test('status offers adding a device only to a recent sign-in', async (t) => {
  await enroll(newAuthenticator(0));
  for (const [age, canEnroll] of [
    [60, true],
    [STALE_SECONDS, false],
  ] as const) {
    const res = await statusRoute.GET(
      new NextRequest(`${ORIGIN}/api/auth/status`, {
        headers: { cookie: `ks_session=${await sessionAged(t, age)}` },
      })
    );
    const body = (await res.json()) as { sessionActive: boolean; canEnroll: boolean };
    assert.equal(body.sessionActive, true);
    assert.equal(body.canEnroll, canEnroll, `${age} s old`);
  }
});

// --- (11) a removal or a suspension wins over a login under way ----------------------

test('a passkey removed during its own login stays removed', async (t) => {
  const kept = newAuthenticator(1);
  const lost = newAuthenticator(1);
  await enroll(kept);
  await enroll(lost);
  const id = b64u(lost.id);

  // The removal lands between the metadata write's read and its write.
  const get = fake.get.bind(fake);
  let armed = false;
  const evaluate = fake.eval.bind(fake);
  t.mock.method(fake, 'eval', async (...call: Parameters<typeof evaluate>) => {
    if (call[1][0].startsWith('ks:wa:ctr:')) armed = true;
    return evaluate(...call);
  });
  t.mock.method(fake, 'get', async (key: string) => {
    const value = await get(key);
    if (armed && key === `ks:wa:cred:${id}`) {
      armed = false;
      assert.equal(await store.removeCredential(id, false), 'removed');
    }
    return value;
  });

  const res = await login(lost, 2);
  assert.equal(res.status, 401);
  assert.ok(!setCookies(res).get('ks_session'), 'a removed passkey was given a session');
  assert.equal(fake.strings.has(`ks:wa:cred:${id}`), false, 'the record came back');
  assert.equal((await login(lost, 3)).status, 401);
});

test('a passkey the device list does not hold cannot sign in', async () => {
  const device = newAuthenticator(1);
  await enroll(newAuthenticator(1));
  await enroll(device);
  fake.sets.get('ks:wa:creds')?.delete(b64u(device.id));

  assert.equal((await login(device, 2)).status, 401);
});

test('a removal right after a login’s checks ends the session that login gets', async (t) => {
  const kept = newAuthenticator(1);
  const lost = newAuthenticator(1);
  await enroll(kept);
  await enroll(lost);
  const id = b64u(lost.id);

  // The removal lands as soon as the login has written the passkey's last use.
  let removed = false;
  const removeOnceUsed = async () => {
    const record = fake.strings.get(`ks:wa:cred:${id}`);
    if (removed || !record || JSON.parse(record).lastUsedAt === null) return;
    removed = true;
    assert.equal(await store.removeCredential(id, false), 'removed');
  };
  for (const method of ['set', 'eval'] as const) {
    const original = fake[method].bind(fake) as (...args: unknown[]) => Promise<unknown>;
    t.mock.method(fake, method, async (...args: unknown[]) => {
      const value = await original(...args);
      await removeOnceUsed();
      return value;
    });
  }

  const session = setCookies(await login(lost, 2)).get('ks_session');
  assert.ok(removed, 'the removal never ran');
  assert.ok(session, 'the login finished before the removal');
  assert.equal((await listDevices(session)).status, 401);
});

test('suspending a passkey ends the sessions already open', async () => {
  const device = newAuthenticator(5);
  await enroll(device);
  const session = await sessionFrom(device, 6);

  assert.equal((await login(device, 6)).status, 403);
  assert.equal((await listDevices(session)).status, 401);
});
