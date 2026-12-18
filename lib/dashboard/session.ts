/**
 * The page-level session check every /dashboard page runs, on top of the
 * proxy's gate: a layout does not re-run on client navigation, and the proxy
 * alone is one matcher typo away from an open page.
 *
 * SERVER ONLY.
 */

import { cookies, headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { requireAdmin } from '@/lib/auth/guard';

/** The login page, sending the owner back to `path` (same-origin path, query allowed). */
export function loginPath(path: string): string {
  return `/auth/keystatic?next=${encodeURIComponent(path)}`;
}

/**
 * Whether this request carries a current CMS session. The enroll token never
 * counts: it enrolls passkeys and opens nothing else.
 */
export async function hasDashboardSession(): Promise<boolean> {
  const auth = await requireAdmin({ headers: await headers(), cookies: await cookies() });
  return auth.ok && auth.via === 'session';
}

/** Redirects to the login page unless the request has a current session. */
export async function requireDashboardSession(path: string): Promise<void> {
  if (!(await hasDashboardSession())) redirect(loginPath(path));
}
