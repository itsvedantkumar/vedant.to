/**
 * Which requests are the diary's. Production answers on DIARY_HOST alone;
 * every other environment (preview, local, tests) on diary.localhost alone, so
 * a preview deployment never serves the diary on its vercel.app host.
 *
 * Imports no Redis or WebAuthn: proxy.ts runs this on every diary request.
 */

import { DIARY_HOST, DIARY_URL } from '@/lib/constants';
import { runtimeEnv } from '@/lib/env';
import { DIARY_DEV_HOST } from '@/lib/diary/headers.mjs';

type HeaderBag = { headers: { get(name: string): string | null } };

const DEV_HOST_RE = /^diary\.localhost(?::\d{1,5})?$/;

function inProduction(): boolean {
  return runtimeEnv().VERCEL_ENV === 'production';
}

export function isDiaryHost(host: string | null | undefined): boolean {
  if (!host) return false;
  // Lowercased hostname without the port, as Next's host matcher sees it.
  const hostname = host.split(':', 1)[0].toLowerCase();
  return hostname === (inProduction() ? DIARY_HOST : DIARY_DEV_HOST);
}

/**
 * The one origin the diary's routes accept from this request's host, or null
 * when the request is not on the diary. In production that is DIARY_URL, never
 * anything derived from the Host header.
 */
export function diaryOrigin(req: HeaderBag): string | null {
  const host = req.headers.get('host');
  if (inProduction()) return isDiaryHost(host) ? DIARY_URL : null;
  return host && DEV_HOST_RE.test(host) ? `http://${host}` : null;
}
