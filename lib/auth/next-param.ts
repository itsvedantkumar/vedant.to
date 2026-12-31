/** The diary's setup. This and ENROLL_PATH are all a login may return to under /auth. */
export const DIARY_SETUP_PATH = '/auth/keystatic/diary';

/** Device management, which asks for a new sign-in before a passkey changes. */
export const ENROLL_PATH = '/auth/keystatic/enroll';

/** The dashboard (with any path or query under it) or anything under /keystatic. */
const ADMIN_PATH = /^\/(?:dashboard(?:[/?]|$)|keystatic)/;

/**
 * Only ever redirect back into the back office: the dashboard, the Keystatic
 * editor, or exactly the diary's setup page or the device page. An unvalidated `?next=` would be
 * an open redirect.
 */
export function safeNext(raw: string | null | undefined): string {
  const fallback = '/dashboard';
  if (!raw) return fallback;
  if (raw === DIARY_SETUP_PATH || raw === ENROLL_PATH) return raw;
  if (!ADMIN_PATH.test(raw)) return fallback;
  if (raw.startsWith('//') || raw.includes('\\')) return fallback;
  return raw;
}
