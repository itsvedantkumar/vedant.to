// Malformed-input coverage for every route handler that accepts external input.
//
// Each case below sends a body or query string that is well-formed
// JSON but wrong-typed, and asserts the handler answers 4xx from its schema
// instead of carrying the value deeper. Before lib/validation.ts existed these
// requests either got a status that described the wrong thing (401
// "authentication failed" for a body that was never compared) or reached Redis
// and came back 503 — i.e. the input was travelling past the boundary.
//
// Deliberately no Redis here: the point is that validation rejects before any
// I/O, so a handler that answers 400 has proven it never got there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';

// next/server ships with no package.json "exports" map, so Node's strict ESM
// resolver refuses the extensionless "next/server" specifier. Same workaround
// as tests/guard.test.ts and tests/whisper-route.test.ts.
register(
  'data:text/javascript,' +
    encodeURIComponent(
      `export function resolve(specifier, context, nextResolve) {
         if (specifier === 'next/server') return nextResolve('next/server.js', context);
         return nextResolve(specifier, context);
       }`
    ),
  import.meta.url
);

// Pinned so lib/auth/guard.ts's checkOrigin takes the non-production branch
// (which accepts the http://localhost:3000 ORIGIN below) regardless of the
// shell this file runs in — a Vercel build container exports NODE_ENV=
// production, and every request here would otherwise fail origin checking
// with 403 before reaching the validation logic under test.
// (Object.assign, not `process.env.NODE_ENV =`, because @types/node/next
// declares NODE_ENV readonly and a direct assignment fails tsc.)
Object.assign(process.env, { NODE_ENV: 'test' });

// Read at module scope by the routes and by lib/auth/guard.ts, so it has to be
// set before the first import below.
process.env.KEYSTATIC_SESSION_SECRET = 'test-session-secret-at-least-32-chars!!';

const { NextRequest } = await import('next/server');
const { CHALLENGE_COOKIE, SESSION_COOKIE, signSession } =
  await import('@/lib/auth/session');
const { POST: registerVerifyPOST } =
  await import('@/app/api/auth/webauthn/register/verify/route');
const { POST: authVerifyPOST } =
  await import('@/app/api/auth/webauthn/authenticate/verify/route');
const { DELETE: credentialsDELETE } =
  await import('@/app/api/auth/webauthn/credentials/route');

type Req = InstanceType<typeof NextRequest>;

const ORIGIN = 'http://localhost:3000';

function jsonReq(url: string, body: unknown, extraHeaders: HeadersInit = {}): Req {
  return new NextRequest(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: ORIGIN,
      ...Object.fromEntries(new Headers(extraHeaders)),
    },
    body: JSON.stringify(body),
  });
}

/** A passkey session, so requireAdmin lets the request through to validation. */
const SESSION = `${SESSION_COOKIE}=${await signSession(
  { m: 'passkey' },
  process.env.KEYSTATIC_SESSION_SECRET
)}`;

// --- /api/auth/webauthn/register/verify -------------------------------------

function withChallenge(url: string, body: unknown): Req {
  return jsonReq(url, body, { cookie: `${CHALLENGE_COOKIE}=test-nonce` });
}

test('register/verify: a credential-shaped body missing required fields is rejected', async () => {
  const res = await registerVerifyPOST(
    withChallenge('http://localhost:3000/api/auth/webauthn/register/verify', {
      response: { id: 'abc' },
    })
  );
  // 400, not the 503 a Redis round-trip would produce: the request never got
  // as far as burnChallenge.
  assert.equal(res.status, 400);
});

test('register/verify: non-string label is rejected', async () => {
  const res = await registerVerifyPOST(
    withChallenge('http://localhost:3000/api/auth/webauthn/register/verify', {
      response: {
        id: 'abc',
        rawId: 'abc',
        type: 'public-key',
        response: { clientDataJSON: 'x', attestationObject: 'y' },
      },
      label: { name: 'laptop' },
    })
  );
  assert.equal(res.status, 400);
});

// --- /api/auth/webauthn/authenticate/verify ---------------------------------

test('authenticate/verify: assertion missing response fields is rejected', async () => {
  const res = await authVerifyPOST(
    withChallenge('http://localhost:3000/api/auth/webauthn/authenticate/verify', {
      id: 'abc',
      rawId: 'abc',
      type: 'public-key',
      response: { clientDataJSON: 'x' },
    })
  );
  assert.equal(res.status, 400);
  // The wording stays generic — a schema must not become the enumeration
  // oracle the rest of this route is careful not to be.
  assert.equal((await res.json()).error, 'authentication failed');
});

test('authenticate/verify: wrong credential type is rejected', async () => {
  const res = await authVerifyPOST(
    withChallenge('http://localhost:3000/api/auth/webauthn/authenticate/verify', {
      id: 'abc',
      rawId: 'abc',
      type: 'password',
      response: { clientDataJSON: 'x', authenticatorData: 'y', signature: 'z' },
    })
  );
  assert.equal(res.status, 400);
});

// --- /api/auth/webauthn/credentials (DELETE) --------------------------------

test('credentials DELETE: id outside the base64url alphabet is rejected', async () => {
  const req = new NextRequest(
    'http://localhost:3000/api/auth/webauthn/credentials?id=../../etc/passwd',
    { method: 'DELETE', headers: { origin: ORIGIN, cookie: SESSION } }
  );
  const res = await credentialsDELETE(req);
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'invalid_request');
});

test('credentials DELETE: missing id is still a 400', async () => {
  const req = new NextRequest('http://localhost:3000/api/auth/webauthn/credentials', {
    method: 'DELETE',
    headers: { origin: ORIGIN, cookie: SESSION },
  });
  assert.equal((await credentialsDELETE(req)).status, 400);
});
