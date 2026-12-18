import { requireDashboardSession } from '@/lib/dashboard/session';
import { KeystaticApp } from './keystatic-app';

/**
 * The editor checks the session itself, on top of the proxy's gate: Vercel
 * routes spellings the proxy never sees (`/keystatic/../x`, `/keystatic/...rsc`
 * reach the proxy already normalised to another path) to this page.
 */
export default async function KeystaticPage() {
  await requireDashboardSession('/keystatic');
  return <KeystaticApp />;
}
