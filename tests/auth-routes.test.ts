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
// @/lib/auth/guard (requireAdmin/checkOrigin/jsonError), @/lib/webauthn/store
// and @keystatic/next/route-handler are stubbed via a node:module resolve
// hook (same idiom as tests/draft-invariant.test.ts and tests/guard.test.ts) —
// no Redis, no real WebAuthn ceremony, no @keystatic/core. next/server's
// after() needs a request scope that only the Next server creates, so it is
// replaced by one that records the task.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import type { AdminGranted } from '@/lib/auth/guard';

function toDataUrl(source: string): string {
  return 'data:text/javascript,' + encodeURIComponent(source);
}

// --- stub: @/lib/auth/guard ---------------------------------------------
// checkOrigin/checkOriginOrAbsent are covered against the real module in
// tests/guard.test.ts. requireAdmin returns whatever the test placed on
// globalThis.__adminAuth.
const guardStubUrl = toDataUrl(`
  export function checkOrigin(req) { return true; }
  export function checkOriginOrAbsent(req) { return true; }
  export function jsonError(status, error) {
    return new Response(JSON.stringify({ error }), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }
  export async function requireAdmin(req) {
    return globalThis.__adminAuth;
  }
`);

// --- stub: @/lib/webauthn/store ------------------------------------------
// removeCredential records its arguments and answers globalThis.__removeResult.
const storeStubUrl = toDataUrl(`
  export async function removeCredential(id, allowLast) {
    globalThis.__removeCalls.push([id, allowLast]);
    return globalThis.__removeResult;
  }
  export function isRedisUnavailable(err) { return false; }
  export async function listCredentials() { return []; }
`);

// --- stub: @keystatic/next/route-handler ---------------------------------
// Records whether the inner handler was reached at all.
const routeHandlerStubUrl = toDataUrl(`
  export function makeRouteHandler(opts) {
    return {
      GET: async (request) => {
        globalThis.__innerCalls.push('GET');
        return new Response(JSON.stringify({ inner: true }), { status: 200 });
      },
      POST: async (request) => {
        globalThis.__innerCalls.push('POST');
        return new Response(JSON.stringify({ inner: true }), { status: 200 });
      },
    };
  }
`);

// --- stub: keystatic.config.ts -------------------------------------------
const configStubUrl = toDataUrl(`export default { stub: true };`);

register(
  toDataUrl(`
    export async function resolve(specifier, context, nextResolve) {
      if (specifier === 'next/server') {
        // next/server ships with no "exports" map, so the file name is needed;
        // everything but after() is the real module.
        const real = await nextResolve('next/server.js', context);
        return {
          url: 'data:text/javascript,' + encodeURIComponent(
            'export * from ' + JSON.stringify(real.url) + ';' +
            'export function after(task) { globalThis.__afterTasks.push(task); }'
          ),
          shortCircuit: true,
        };
      }
      if (specifier === '@/lib/auth/guard') {
        return { url: ${JSON.stringify(guardStubUrl)}, shortCircuit: true };
      }
      if (specifier === '@/lib/webauthn/store') {
        return { url: ${JSON.stringify(storeStubUrl)}, shortCircuit: true };
      }
      if (specifier === '@keystatic/next/route-handler') {
        return { url: ${JSON.stringify(routeHandlerStubUrl)}, shortCircuit: true };
      }
      if (specifier === '../../../../keystatic.config') {
        return { url: ${JSON.stringify(configStubUrl)}, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    }
  `),
  import.meta.url
);

// Dynamic, not static: the resolve hook above has to be registered before the
// routes and their imports load, and static imports are hoisted above it.
const { DELETE } = await import('@/app/api/auth/webauthn/credentials/route');
const { GET, POST } = await import('@/app/api/keystatic/[...params]/route');
const { NextRequest } = await import('next/server');

function reset(auth: AdminGranted, removeResult?: string): void {
  Reflect.set(globalThis, '__adminAuth', auth);
  Reflect.set(globalThis, '__removeResult', removeResult);
  Reflect.set(globalThis, '__removeCalls', []);
  Reflect.set(globalThis, '__afterTasks', []);
  Reflect.set(globalThis, '__innerCalls', []);
}

function recorded(name: string): unknown[] {
  return Reflect.get(globalThis, name);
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
  session: { v: 1, sub: 'admin', m: 'passkey', iat: 0, exp: 0, jti: 'b' },
};

const CRED_ID = 'cred-abc123_XYZ';

// --- DELETE /api/auth/webauthn/credentials -------------------------------

test('DELETE by a passkey session may not remove the last passkey', async () => {
  reset(passkeySession, 'last');

  const res = await DELETE(deleteReq(CRED_ID));

  assert.equal(res.status, 409);
  assert.match((await res.json()).error, /KEYSTATIC_ENROLL_TOKEN/);
  assert.deepEqual(recorded('__removeCalls'), [[CRED_ID, false]]);
  assert.deepEqual(recorded('__afterTasks'), []);
});

test('DELETE by the enroll token may remove the last passkey', async () => {
  reset(tokenAuth, 'removed');

  const res = await DELETE(deleteReq(CRED_ID));

  assert.equal(res.status, 200);
  assert.deepEqual(recorded('__removeCalls'), [[CRED_ID, true]]);
});

test('DELETE that removes a passkey answers 200 and sends the alert after the response', async () => {
  reset(passkeySession, 'removed');

  const res = await DELETE(deleteReq(CRED_ID));

  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(recorded('__afterTasks').length, 1);
});

test('DELETE of an unknown id answers 404', async () => {
  reset(passkeySession, 'missing');

  const res = await DELETE(deleteReq(CRED_ID));

  assert.equal(res.status, 404);
  assert.deepEqual(recorded('__afterTasks'), []);
});

// --- gated() in app/api/keystatic/[...params]/route.ts -------------------

test('a passkey session reaches the inner handler on GET and POST', async () => {
  reset(passkeySession);

  assert.equal((await GET(keystaticReq('GET'))).status, 200);
  assert.equal((await POST(keystaticReq('POST'))).status, 200);
  assert.deepEqual(recorded('__innerCalls'), ['GET', 'POST']);
});

test('the enroll token does not open the CMS', async () => {
  reset(tokenAuth);

  assert.equal((await GET(keystaticReq('GET'))).status, 401);
  assert.equal((await POST(keystaticReq('POST'))).status, 401);
  assert.deepEqual(recorded('__innerCalls'), []);
});
