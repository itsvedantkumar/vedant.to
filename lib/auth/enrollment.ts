import type { AdminGranted } from '@/lib/auth/guard';
import type { SessionPayload } from '@/lib/auth/session';

/** How recent a session's sign-in must be to add or remove a passkey. */
export const FRESH_SIGN_IN_SEC = 5 * 60;

/** Whether the session's passkey sign-in was at most FRESH_SIGN_IN_SEC ago. */
export function signedInRecently(session: Pick<SessionPayload, 'iat'>): boolean {
  return Math.floor(Date.now() / 1000) - session.iat <= FRESH_SIGN_IN_SEC;
}

/**
 * Why this caller must sign in again before it changes the passkeys, or null.
 * A passkey outlives every session, so a session changes them only right after
 * its sign-in: a copied cookie or a browser left open is not enough. The
 * enroll token needs no sign-in, so recovery never depends on one.
 */
export function signInAgainReason(
  auth: Pick<AdminGranted, 'via' | 'session'>
): string | null {
  if (auth.via === 'token') return null;
  if (auth.session && signedInRecently(auth.session)) return null;
  return 'please sign in again: adding or removing a passkey needs a sign-in from the last 5 minutes.';
}

export type EnrollmentAuth = Pick<AdminGranted, 'via'>;

export const FIRST_PASSKEY_NEEDS_TOKEN =
  'the first passkey can only be enrolled with KEYSTATIC_ENROLL_TOKEN';

/**
 * Who may add a new passkey. Pure policy, no I/O — kept in its own module so it
 * stays directly testable.
 *
 *   - one or more passkeys enrolled → a passkey session (just signed in, see
 *     signInAgainReason) or KEYSTATIC_ENROLL_TOKEN
 *   - zero enrolled                 → only KEYSTATIC_ENROLL_TOKEN
 *
 * A session with zero credentials outlived the passkey that minted it, so it
 * proves nothing about who holds a device now. The token is set on Vercel,
 * which only the account owner can do; that is also how losing every device is
 * recovered.
 */
export function enrollmentBlockedReason(
  auth: EnrollmentAuth,
  existingCredentials: number
): string | null {
  if (auth.via === 'token') return null;
  if (existingCredentials > 0) return null;
  return FIRST_PASSKEY_NEEDS_TOKEN;
}
