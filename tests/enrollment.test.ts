// Covers lib/auth/enrollment.ts — who may add a passkey. A passkey session
// may add another device; the first device, when none exists, needs the
// KEYSTATIC_ENROLL_TOKEN that only the account owner can set on Vercel.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { enrollmentBlockedReason } from '@/lib/auth/enrollment';

test('zero passkeys enrolled: the token may enroll', () => {
  assert.equal(enrollmentBlockedReason({ via: 'token' }, 0), null);
});

test('zero passkeys enrolled: a session may not enroll', () => {
  assert.match(
    enrollmentBlockedReason({ via: 'session' }, 0) ?? '',
    /KEYSTATIC_ENROLL_TOKEN/
  );
});

test('one or more passkeys: a passkey session may enroll', () => {
  assert.equal(enrollmentBlockedReason({ via: 'session' }, 1), null);
  assert.equal(enrollmentBlockedReason({ via: 'session' }, 3), null);
});

test('one or more passkeys: the token may enroll', () => {
  assert.equal(enrollmentBlockedReason({ via: 'token' }, 1), null);
});
