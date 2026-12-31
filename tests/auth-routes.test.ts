// Covers what two route handlers do with requireAdmin's verdict:
//
// app/api/auth/webauthn/credentials/route.ts DELETE:
//   only the enroll token may remove the last passkey. The route passes that
//   decision to the store's atomic removeCredential and maps its answer to a
//   status; the removal alert is sent after the response.
// app/api/keystatic/[...params]/route.ts gated():
//   only a passkey session reaches the inner Keystatic handler. The enroll
//   token is for enrollment, not git writes.
//
// @/lib/auth/guard (requireAdmin/checkOrigin/jsonError), @/lib/webauthn/store,
// @keystatic/next/route-handler and keystatic.config are replaced by fakes in
// tests/fakes/: no Redis, no real WebAuthn ceremony, no @keystatic/core.
// next/server's after() needs a request scope that only the Next server
// creates, so it is replaced by one that records the task.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AdminGranted } from '@/lib/auth/guard';
import { stub } from '@/tests/alias-hook.mjs';
import { guard } from '@/tests/fakes/auth-guard';
import { innerCalls } from '@/tests/fakes/keystatic';
import { afterTasks } from '@/tests/fakes/next-server';
import { store } from '@/tests/fakes/webauthn-store';

stub('next/server', '@/tests/fakes/next-server');
stub('@/lib/auth/guard', '@/tests/fakes/auth-guard');
stub('@/lib/webauthn/store', '@/tests/fakes/webauthn-store');
stub('@keystatic/next/route-handler', '@/tests/fakes/keystatic');
stub('@/keystatic.config', '@/tests/fakes/keystatic');

// Dynamic, not static: the stubs above have to be in place before the routes
// and their imports load, and static imports are hoisted above them.
const { DELETE } = await import('@/app/api/auth/webauthn/credentials/route');
const { GET, POST } = await import('@/app/api/keystatic/[...params]/route');
const { NextRequest } = await import('next/server');

function reset(
  auth: AdminGranted,
  removeResult: typeof store.removeResult = 'removed'
): void {
  guard.auth = auth;
  store.removeResult = removeResult;
  store.removeCalls.length = 0;
  afterTasks.length = 0;
  innerCalls.length = 0;
}

function deleteReq(id: string): InstanceType<typeof NextRequest> {
  return new NextRequest(`http://localhost:3000/api/auth/webauthn/credentials?id=${id}`, {
    method: 'DELETE',
    headers: { origin: 'http://localhost:3000' },
  });
}

function keystaticReq(method: 'GET' | 'POST'): InstanceType<typeof NextRequest> {
  return new NextRequest('http://localhost:3000/api/keystatic/collection/posts', {
    method,
  });
}

const tokenAuth: AdminGranted = { ok: true, via: 'token', session: null };
const passkeySession: AdminGranted = {
  ok: true,
  via: 'session',
  session: {
    v: 1,
    sub: 'admin',
    m: 'passkey',
    iat: Math.floor(Date.now() / 1000),
    exp: 0,
    jti: 'b',
  },
};

const CRED_ID = 'cred-abc123_XYZ';

// --- DELETE /api/auth/webauthn/credentials -------------------------------

test('DELETE by a passkey session may not remove the last passkey', async () => {
  reset(passkeySession, 'last');

  const res = await DELETE(deleteReq(CRED_ID));

  assert.equal(res.status, 409);
  assert.match((await res.json()).error, /KEYSTATIC_ENROLL_TOKEN/);
  assert.deepEqual(store.removeCalls, [[CRED_ID, false]]);
  assert.deepEqual(afterTasks, []);
});

test('DELETE by the enroll token may remove the last passkey', async () => {
  reset(tokenAuth, 'removed');

  const res = await DELETE(deleteReq(CRED_ID));

  assert.equal(res.status, 200);
  assert.deepEqual(store.removeCalls, [[CRED_ID, true]]);
});

test('DELETE that removes a passkey answers 200 and sends the alert after the response', async () => {
  reset(passkeySession, 'removed');

  const res = await DELETE(deleteReq(CRED_ID));

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(afterTasks.length, 1);
});

test('DELETE of an unknown id answers 404', async () => {
  reset(passkeySession, 'missing');

  const res = await DELETE(deleteReq(CRED_ID));

  assert.equal(res.status, 404);
  assert.deepEqual(afterTasks, []);
});

// --- gated() in app/api/keystatic/[...params]/route.ts -------------------

test('a passkey session reaches the inner handler on GET and POST', async () => {
  reset(passkeySession);

  assert.equal((await GET(keystaticReq('GET'))).status, 200);
  assert.equal((await POST(keystaticReq('POST'))).status, 200);
  assert.deepEqual(innerCalls, ['GET', 'POST']);
});

test('the enroll token does not open the CMS', async () => {
  reset(tokenAuth);

  assert.equal((await GET(keystaticReq('GET'))).status, 401);
  assert.equal((await POST(keystaticReq('POST'))).status, 401);
  assert.deepEqual(innerCalls, []);
});
