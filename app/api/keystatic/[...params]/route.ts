import { makeRouteHandler } from '@keystatic/next/route-handler';
import { NextRequest } from 'next/server';
import { jsonError, requireAdmin } from '@/lib/auth/guard';
import { refusedCallback, withState } from '@/lib/auth/keystatic-github';
import config from '../../../../keystatic.config';

export const dynamic = 'force-dynamic';

const inner = makeRouteHandler({ config });

/**
 * Second gate behind proxy.ts, so a proxy bypass still meets the same rule:
 * only a passkey session reaches Keystatic. The enroll token is for adding a
 * passkey, not for git writes. Unlike the proxy, requireAdmin also checks the
 * session epoch, so a revoked cookie never reads or writes through this
 * handler. A GitHub sign-in ends only in the browser that started it.
 */
async function gated(
  req: NextRequest,
  handle: (request: Request) => Promise<Response>
): Promise<Response> {
  const auth = await requireAdmin(req);
  if (!auth.ok) return jsonError(auth.status, auth.error);
  if (auth.via !== 'session') return jsonError(401, 'unauthorized');
  return refusedCallback(req) ?? withState(await handle(req));
}

export function GET(req: NextRequest): Promise<Response> {
  return gated(req, inner.GET);
}

export function POST(req: NextRequest): Promise<Response> {
  return gated(req, inner.POST);
}
