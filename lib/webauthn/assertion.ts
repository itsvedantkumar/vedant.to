/**
 * Verifies a passkey assertion against a stored CMS credential: the
 * signature, user verification, the clone-detection counter and the
 * credential's metadata. Used by the CMS login only; the diary has its own
 * passkeys and its own copy of these checks (lib/diary/credentials.ts
 * verifyDiaryAssertion). Node runtime only. Redis errors propagate to the caller.
 */

import { verifyAuthenticationResponse } from '@simplewebauthn/server';
import { b64UrlToBytes } from '@/lib/auth/session';
import type { RelyingParty } from '@/lib/webauthn/config';
import {
  bumpCounter,
  getCredential,
  suspendCredential,
  updateCredential,
} from '@/lib/webauthn/store';
import type { AuthenticationResponseInput } from '@/lib/validation';

// Never echo the library's exception text: it distinguishes "no such credential"
// from "bad signature", which is an enumeration oracle.
export const ASSERTION_FAILED = 'authentication failed';

export type AssertionResult =
  { ok: true; credentialId: string } | { ok: false; status: 401 | 403; error: string };

export async function verifyPasskeyAssertion({
  response,
  expectedChallenge,
  rp,
}: {
  response: AuthenticationResponseInput;
  expectedChallenge: string;
  rp: RelyingParty;
}): Promise<AssertionResult> {
  const failed = (
    status: 401 | 403 = 401,
    error = ASSERTION_FAILED
  ): AssertionResult => ({
    ok: false,
    status,
    error,
  });

  const cred = await getCredential(response.id);
  if (!cred || cred.suspended) return failed();

  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge,
      expectedOrigin: rp.origins,
      expectedRPID: rp.rpID,
      requireUserVerification: true,
      credential: {
        id: cred.id,
        publicKey: b64UrlToBytes(cred.publicKey),
        // Deliberately 0, not cred.counter: that disables the library's own
        // counter check (@simplewebauthn/server v13 throws
        // `Response counter value N was lower than expected M` *before* it
        // verifies the signature, so an unsigned forged assertion could trip
        // it). We redo the comparison below, after the signature is proven.
        counter: 0,
        transports: cred.transports,
      },
    });
  } catch {
    // Any verification failure is just a 401. Suspension is never inferred
    // from the library's exception text: the wording is not API surface, so
    // a reworded upstream message would silently disable clone detection and
    // an unrelated error mentioning "counter" would brick a real hardware key.
    return failed();
  }

  if (!verification.verified) return failed();

  // Clone detection, on verified data only. Per WebAuthn §6.1.1, a signature
  // counter that fails to advance means the same credential is in use from
  // two places — disable it rather than merely refusing this attempt.
  // Caveat: synced passkeys (iCloud Keychain, Google Password Manager) always
  // report signCount 0; zero on both sides is spec-legal and must NOT suspend,
  // so this only ever fires for hardware keys that do maintain a counter.
  // The compare and the write happen in one Redis script. Doing them here
  // would race: two concurrent assertions could both read the old counter,
  // both accept, and both write — precisely the cloned-authenticator case.
  const newCounter = verification.authenticationInfo.newCounter;
  const bump = await bumpCounter(cred.id, newCounter, cred.counter);
  if (bump === 'regressed') {
    // suspendCredential writes a separate key (suspKey), not credKey, so the
    // metadata write below — on a concurrent request signing the accepted
    // counter — can never race it back to unset. See lib/webauthn/store.ts.
    await suspendCredential(cred.id);
    return failed(403, 'credential suspended');
  }
  if (bump === 'error') {
    // Couldn't establish whether the counter advanced. Refuse this attempt
    // rather than accept on faith; it's retryable and suspends nothing.
    return failed();
  }

  // Metadata only. The counter is NOT re-written here: bumpCounter already
  // committed it atomically, and this path writes back a record it read earlier,
  // which would clobber a concurrent bump with a stale value.
  const kept = await updateCredential(cred.id, {
    lastUsedAt: Date.now(),
    backedUp: verification.authenticationInfo.credentialBackedUp,
    deviceType: verification.authenticationInfo.credentialDeviceType,
  });
  // Removed since it was read above.
  if (!kept) return failed();

  return { ok: true, credentialId: cred.id };
}
