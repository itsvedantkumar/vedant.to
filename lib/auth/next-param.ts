/** The one page under /auth a login may return to: the diary's setup. */
export const DIARY_SETUP_PATH = '/auth/keystatic/diary';

/** The dashboard (with any path or query under it) or anything under /keystatic. */
const ADMIN_PATH = /^\/(?:dashboard(?:[/?]|$)|keystatic)/;

/**
 * Only ever redirect back into the back office: the dashboard, the Keystatic
 * editor, or exactly the diary's setup page. An unvalidated `?next=` would be
 * an open redirect.
 */
export function safeNext(raw: string | null | undefined): string {
  const fallback = '/dashboard';
  if (!raw) return fallback;
  if (raw === DIARY_SETUP_PATH) return raw;
  if (!ADMIN_PATH.test(raw)) return fallback;
  if (raw.startsWith('//') || raw.includes('\\')) return fallback;
  return raw;
}
