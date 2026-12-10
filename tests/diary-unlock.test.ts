// Covers lib/diary/unlock.ts and lib/diary/idle.ts: the PRF output is read
// from the assertion and never sent with it, and the idle rule locks at 15
// minutes, not before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AuthenticationResponseJSON } from '@simplewebauthn/browser';
import { IDLE_LOCK_MS, idleExpired } from '@/lib/diary/idle';
import { prfOutput, toServerAssertion } from '@/lib/diary/unlock';

const secret = new Uint8Array(32).fill(9);

function response(clientExtensionResults: object): AuthenticationResponseJSON {
  return {
    id: 'aWQ',
    rawId: 'aWQ',
    response: { clientDataJSON: 'Y2Q', authenticatorData: 'YWQ', signature: 'c2ln' },
    clientExtensionResults,
    type: 'public-key',
  } as AuthenticationResponseJSON;
}

test('the PRF output is read as bytes, from an ArrayBuffer or a view', () => {
  const fromBuffer = prfOutput(response({ prf: { results: { first: secret.buffer } } }));
  assert.deepEqual(new Uint8Array(fromBuffer ?? new ArrayBuffer(0)), secret);
  const fromView = prfOutput(response({ prf: { results: { first: secret } } }));
  assert.deepEqual(new Uint8Array(fromView ?? new ArrayBuffer(0)), secret);
});

test('no PRF output is null, not an error', () => {
  assert.equal(prfOutput(response({})), null);
  assert.equal(prfOutput(response({ prf: { enabled: false } })), null);
  assert.equal(prfOutput(response({ prf: { results: {} } })), null);
});

test('what the server receives carries no extension output at all', () => {
  const withPrf = response({
    prf: { results: { first: secret.buffer } },
    credProps: { rk: true },
  });
  const sent = toServerAssertion(withPrf);
  assert.deepEqual(sent.clientExtensionResults, {});
  assert.doesNotMatch(JSON.stringify(sent), /prf|results/);
  // The original is untouched; the page still needs it.
  assert.ok(prfOutput(withPrf));
});

test('idle locks at 15 minutes, not a moment before', () => {
  const t0 = 1_000_000;
  assert.equal(idleExpired(t0, t0 + IDLE_LOCK_MS - 1), false);
  assert.equal(idleExpired(t0, t0 + IDLE_LOCK_MS), true);
  assert.equal(IDLE_LOCK_MS, 15 * 60_000);
});
