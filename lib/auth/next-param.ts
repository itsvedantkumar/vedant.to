/** The one page outside /keystatic a login may return to: the diary's setup. */
export const DIARY_SETUP_PATH = '/auth/keystatic/diary';

/**
 * Only ever redirect back into the Keystatic admin (or exactly the diary's
 * setup page) — an unvalidated `?next=` would be an open redirect.
 */
export function safeNext(raw: string | null | undefined): string {
  const fallback = '/keystatic';
  if (!raw) return fallback;
  if (raw === DIARY_SETUP_PATH) return raw;
  if (!raw.startsWith('/keystatic')) return fallback;
  if (raw.startsWith('//') || raw.includes('\\')) return fallback;
  return raw;
}
