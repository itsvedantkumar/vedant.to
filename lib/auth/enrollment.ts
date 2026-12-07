import type { AdminGranted } from '@/lib/auth/guard';

export type EnrollmentAuth = Pick<AdminGranted, 'via'>;

/**
 * Who may add a new passkey. Pure policy, no I/O — kept in its own module so it
 * stays directly testable.
 *
 *   - one or more passkeys enrolled → a passkey session or KEYSTATIC_ENROLL_TOKEN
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
  return 'the first passkey can only be enrolled with KEYSTATIC_ENROLL_TOKEN';
}
