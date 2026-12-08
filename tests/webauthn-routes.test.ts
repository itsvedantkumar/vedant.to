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
// the way Upstash does and answers GETDEL atomically. The two Lua scripts these
// routes reach are emulated: the signature-counter CAS with the store's own
// counterAdvances(), and the credential removal by its documented contract.
// tests/integration/redis-cas.test.ts locks both against the real scripts on
// redis-server. A real redis-server is not used here because this file runs in
// the default suite, including on the Vercel build, where redis-server does not
// exist.
//
// @upstash/ratelimit always admits (metering is tests/guard-meter.test.ts's
// subject), and next/server's after() records the task: the real one throws
// outside a Next request scope.
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
  type KeyObject,
} from 'node:crypto';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import type {
  AuthenticationResponseJSON,
  RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { stub } from '@/tests/alias-hook.mjs';
import { afterTasks } from '@/tests/fakes/next-server';
import { setRedis } from '@/tests/fakes/redis';

// --- in-memory Upstash client --------------------------------------------------

type Json = unknown;

class FakeRedis {
  strings = new Map<string, string>();
  sets = new Map<string, Set<string>>();
  /** Bound after the store loads: the counter script's rule, from the store itself. */
  counterAdvances: ((current: number, next: number) => boolean) | null = null;

  reset(): void {
    this.strings.clear();
    this.sets.clear();
  }

  // Upstash serialises with JSON.stringify and parses replies back, so a value
  // that does not survive JSON does not survive here either.
  async get(key: string): Promise<Json> {
    const raw = this.strings.get(key);
    return raw === undefined ? null : JSON.parse(raw);
  }

  async set(key: string, value: Json, _opts?: { ex?: number }): Promise<'OK'> {
    this.strings.set(key, JSON.stringify(value));
    return 'OK';
  }

  async getdel(key: string): Promise<Json> {
    const value = await this.get(key);
    this.strings.delete(key);
    return value;
  }

  async del(...keys: string[]): Promise<number> {
    let n = 0;
    for (const k of keys) if (this.strings.delete(k) || this.sets.delete(k)) n++;
    return n;
  }

  async sadd(key: string, ...members: string[]): Promise<number> {
    const set = this.sets.get(key) ?? new Set<string>();
    this.sets.set(key, set);
    const before = set.size;
    for (const m of members) set.add(m);
    return set.size - before;
  }

  async scard(key: string): Promise<number> {
    return this.sets.get(key)?.size ?? 0;
  }

  async smembers(key: string): Promise<string[]> {
    return [...(this.sets.get(key) ?? [])];
  }

  /** Queued commands applied back to back on exec(), as MULTI/EXEC does. */
  multi() {
    const queued: (() => Promise<unknown>)[] = [];
    const tx = {
      set: (key: string, value: Json) => (queued.push(() => this.set(key, value)), tx),
      del: (...keys: string[]) => (queued.push(() => this.del(...keys)), tx),
      sadd: (key: string, ...members: string[]) => (
        queued.push(() => this.sadd(key, ...members)),
        tx
      ),
      exec: async () => {
        const out: unknown[] = [];
        for (const run of queued) out.push(await run());
        return out;
      },
    };
    return tx;
  }

  async incr(key: string): Promise<number> {
    const next = Number(this.strings.get(key) ?? 0) + 1;
    this.strings.set(key, String(next));
    return next;
  }

  /**
   * BUMP_COUNTER_LUA's contract: 1 advanced and stored, 0 regressed, -1 non-numeric.
   * REMOVE_CREDENTIAL_LUA's contract: -1 not in the set, 0 refused as the last
   * one, 1 removed with its keys and the session epoch (the last key) bumped.
   */
  async eval(_script: string, keys: string[], args: string[]): Promise<number> {
    const [key] = keys;
    if (key === 'ks:wa:creds') {
      const [, ...owned] = keys;
      const set = this.sets.get(key);
      if (!set?.has(args[0])) return -1;
      if (args[1] !== '1' && set.size <= 1) return 0;
      set.delete(args[0]);
      const epoch = owned.length > 3 ? owned.pop() : undefined;
      await this.del(...owned);
      if (epoch) await this.incr(epoch);
      return 1;
    }
    if (!key.startsWith('ks:wa:ctr:') || !this.counterAdvances) {
      throw new Error(`fake redis: no script emulation for ${key}`);
    }
    const current = Number(this.strings.get(key) ?? args[1]);
    const next = Number(args[0]);
    if (!Number.isFinite(current) || !Number.isFinite(next)) return -1;
    if (!this.counterAdvances(current, next)) return 0;
    this.strings.set(key, String(next));
    return 1;
  }
}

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
const { signSession } = await import('@/lib/auth/session');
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

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;

const b64u = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest();

type Authenticator = {
  id: Uint8Array;
  privateKey: KeyObject;
  /** COSE_Key (EC2, ES256, P-256) as the attestation carries it. */
  cose: Uint8Array;
  /** Signature counter this device reports at registration. */
  counter: number;
};

function newAuthenticator(counter: number): Authenticator {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const coord = (v: string | undefined) =>
    new Uint8Array(Buffer.from(v ?? '', 'base64url'));
  const cose = isoCBOR.encode(
    new Map<number, number | Uint8Array>([
      [1, 2], // kty: EC2
      [3, -7], // alg: ES256
      [-1, 1], // crv: P-256
      [-2, coord(jwk.x)],
      [-3, coord(jwk.y)],
    ])
  );
  return { id: new Uint8Array(randomBytes(16)), privateKey, cose, counter };
}

function clientData(type: 'webauthn.create' | 'webauthn.get', challenge: string): Buffer {
  return Buffer.from(
    JSON.stringify({ type, challenge, origin: ORIGIN, crossOrigin: false })
  );
}

function authData(flags: number, counter: number, attested?: Uint8Array): Buffer {
  const ctr = Buffer.alloc(4);
  ctr.writeUInt32BE(counter);
  return Buffer.concat([
    sha256(RP_ID),
    Buffer.from([flags]),
    ctr,
    attested ?? Buffer.alloc(0),
  ]);
}

/** What navigator.credentials.create() returns, attestation 'none'. */
function attest(a: Authenticator, challenge: string): RegistrationResponseJSON {
  const idLen = Buffer.alloc(2);
  idLen.writeUInt16BE(a.id.length);
  const attested = Buffer.concat([Buffer.alloc(16), idLen, a.id, a.cose]); // zero AAGUID
  const attestationObject = isoCBOR.encode(
    new Map<string, string | Uint8Array | Map<string, never>>([
      ['fmt', 'none'],
      ['attStmt', new Map<string, never>()],
      [
        'authData',
        new Uint8Array(authData(FLAG_UP | FLAG_UV | FLAG_AT, a.counter, attested)),
      ],
    ])
  );
  return {
    id: b64u(a.id),
    rawId: b64u(a.id),
    response: {
      clientDataJSON: b64u(clientData('webauthn.create', challenge)),
      attestationObject: b64u(attestationObject),
      transports: ['internal'],
    },
    clientExtensionResults: {},
    type: 'public-key',
  };
}

/** What navigator.credentials.get() returns, signed over `challenge` at `counter`. */
function assertion(
  a: Authenticator,
  challenge: string,
  counter: number
): AuthenticationResponseJSON {
  const data = authData(FLAG_UP | FLAG_UV, counter);
  const cdj = clientData('webauthn.get', challenge);
  // ES256, DER-encoded: what a platform authenticator emits.
  const signature = sign('sha256', Buffer.concat([data, sha256(cdj)]), a.privateKey);
  return {
    id: b64u(a.id),
    rawId: b64u(a.id),
    response: {
      clientDataJSON: b64u(cdj),
      authenticatorData: b64u(data),
      signature: b64u(signature),
    },
    clientExtensionResults: {},
    type: 'public-key',
  };
}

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

// Logout must not be a way for anyone who can send an Origin header to end the
// owner's session: only a current session revokes.
test('a logout without a current session revokes nothing', async () => {
  const device = newAuthenticator(1);
  await enroll(device);
  const session = await sessionFrom(device, 2);

  for (const caller of NO_CREDENTIAL.map(([, c]) => c)) {
    assert.equal((await logout(caller)).status, 200);
  }
  assert.equal((await listDevices(session)).status, 200);
});
