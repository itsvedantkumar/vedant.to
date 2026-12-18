/**
 * Which requests are the admin host's (docs/admin.md). Only a production
 * deployment has one: ADMIN_HOST alone. Every other environment (preview,
 * local, tests) has no admin host and serves the dashboard and the editor by
 * path on its default host.
 *
 * Imports no Redis or WebAuthn: proxy.ts runs this on every request it sees.
 */

import { ADMIN_HOST } from '@/lib/constants';
import { runtimeEnv } from '@/lib/env';

export function isAdminHost(host: string | null | undefined): boolean {
  if (!host || runtimeEnv().VERCEL_ENV !== 'production') return false;
  // Lowercased hostname without the port, as Next's host matcher sees it.
  return host.split(':', 1)[0].toLowerCase() === ADMIN_HOST;
}
