import { NextRequest, NextResponse } from 'next/server';
import { clearOwnerCookie } from '@/lib/analytics';
import { clearGitHubCookies } from '@/lib/auth/keystatic-github';
import { clearSessionCookie } from '@/lib/auth/session';
import { checkOrigin, jsonError, requireAdmin } from '@/lib/auth/guard';
import { isProduction } from '@/lib/env';
import { revokeSessions } from '@/lib/webauthn/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * The owner mark and the editor's GitHub sign-in are cleared whatever happens
 * to the server-side revocation: this browser is no longer "you".
 */
function cleared(res: NextResponse): NextResponse {
  res.headers.append('Set-Cookie', clearOwnerCookie());
  for (const cookie of clearGitHubCookies()) res.headers.append('Set-Cookie', cookie);
  res.headers.set('Cache-Control', 'no-store');
  return res;
}

/**
 * Clears the cookies and bumps the session epoch, which revokes every session,
 * including a copy of this cookie held elsewhere. Only a current session
 * revokes: anyone can send an Origin header, and logout must not be a way to
 * end the owner's session without holding it. When the revocation fails, the
 * session cookie stays: the retry needs it to revoke.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  if (!checkOrigin(req)) return jsonError(403, 'bad origin');

  const auth = await requireAdmin(req);
  // The session's standing could not be read, so it could not be revoked either.
  if (!auth.ok && auth.status === 503) return cleared(jsonError(503, auth.error));
  if (auth.ok && auth.via === 'session') {
    try {
      await revokeSessions();
    } catch {
      // Outside production there may be no Redis to revoke in, as with the
      // epoch check itself.
      if (isProduction()) return cleared(jsonError(503, 'sessions not revoked'));
    }
  }

  return cleared(
    NextResponse.json({ ok: true }, { headers: { 'Set-Cookie': clearSessionCookie() } })
  );
}
