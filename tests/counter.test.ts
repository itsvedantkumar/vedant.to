import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { counterAdvances } from '@/lib/webauthn/store';

/**
 * `counterAdvances` is the specification; the Lua in store.ts is the atomic
 * implementation of the same rule. These tests lock the decision table so a
 * future edit to either has to justify itself.
 *
 * tests/integration/redis-cas.test.ts runs the Lua against a real Redis over
 * this table, including the concurrency case (`npm run test:integration`).
 */
describe('counterAdvances', () => {
  test('normal advance is accepted', () => {
    assert.equal(counterAdvances(5, 6), true);
    assert.equal(counterAdvances(0, 1), true);
    assert.equal(counterAdvances(41, 9000), true);
  });

  test('regression is rejected — the clone signal', () => {
    assert.equal(counterAdvances(6, 5), false);
    assert.equal(counterAdvances(9000, 1), false);
  });

  test('replay at the same non-zero counter is rejected', () => {
    // Two authenticators in lockstep both reporting 5 is the case the whole
    // check exists for.
    assert.equal(counterAdvances(5, 5), false);
  });

  test('synced passkeys (always signCount 0) must never trip it', () => {
    // iCloud Keychain / Google Password Manager report 0 forever. Zero on both
    // sides is spec-legal; suspending here would brick every synced passkey.
    assert.equal(counterAdvances(0, 0), true);
  });

  test('a counter that stops incrementing after use is still rejected', () => {
    // Non-zero stored, zero reported: one side maintains a counter and the
    // other does not, which per spec is a regression.
    assert.equal(counterAdvances(7, 0), false);
  });
});
