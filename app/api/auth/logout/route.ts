import { NextRequest, NextResponse } from 'next/server';
import { clearSessionCookie } from '@/lib/auth/session';
import { checkOrigin, jsonError, requireAdmin } from '@/lib/auth/guard';
import { isProduction } from '@/lib/env';
import { revokeSessions } from '@/lib/webauthn/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function headers(): Record<string, string> {
  return { 'Set-Cookie': clearSessionCookie(), 'Cache-Control': 'no-store' };
}

/** The browser's cookie is cleared whatever happens to the server-side revocation. */
function cleared(res: NextResponse): NextResponse {
  for (const [name, value] of Object.entries(headers())) res.headers.set(name, value);
  return res;
}

/**
 * Clears the cookie and bumps the session epoch, which revokes every session,
 * including a copy of this cookie held elsewhere. Only a current session
 * revokes: anyone can send an Origin header, and logout must not be a way to
 * end the owner's session without holding it.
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

  return NextResponse.json({ ok: true }, { headers: headers() });
}
