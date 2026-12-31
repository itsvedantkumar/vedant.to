import { NextRequest, NextResponse } from 'next/server';
import { SESSION_COOKIE, verifySession } from '@/lib/auth/session';
import { signedInRecently } from '@/lib/auth/enrollment';
import { jsonError, sessionSecret, sessionStanding } from '@/lib/auth/guard';
import { isPasskeysAvailable } from '@/lib/webauthn/config';
import { countCredentials } from '@/lib/webauthn/store';
import { limitByIP, makeRatelimit } from '@/lib/ratelimit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Generous — the login page calls this once. The cap only stops bulk probing
// of the capability surface (enrolledCount === 0 advertises that enrollment
// is still open).
const ratelimit = makeRatelimit('keystatic:status', 30, '1 m');

/**
 * Capability probe so the login UI renders the right affordances. Returns
 * booleans and a count only — never credential ids.
 */
export async function GET(req: NextRequest): Promise<NextResponse> {
  // Fail open on limiter errors: this is a capability probe, not a secret
  // endpoint, and the login UI breaking on a Redis blip is the worse outcome.
  try {
    if (!(await limitByIP(ratelimit, req))) return jsonError(429, 'too many attempts');
  } catch {
    // limiter unavailable — serve the probe
  }

  const secret = sessionSecret();
  const verified = await verifySession(req.cookies.get(SESSION_COOKIE)?.value, secret);
  // A revoked session, or one whose standing cannot be read, is reported as no
  // session, so the pages offer the login instead of calls that will 401.
  const session =
    verified && (await sessionStanding(verified)) === 'current' ? verified : null;

  const passkeysAvailable = isPasskeysAvailable();
  let enrolledCount: number | null = 0;
  if (passkeysAvailable) {
    try {
      enrolledCount = await countCredentials();
    } catch {
      enrolledCount = null;
    }
  }

  return NextResponse.json(
    {
      configured: Boolean(secret),
      passkeysAvailable,
      enrolledCount,
      sessionActive: session !== null,
      // What a passkey session may do, mirroring lib/auth/enrollment.ts: add a
      // device only when one already exists, right after a sign-in. Says nothing about the
      // enroll token, so the probe never reveals whether recovery is open. A
      // Redis failure (null) is never read as zero credentials.
      canEnroll:
        session !== null && signedInRecently(session) && (enrolledCount ?? 0) > 0,
    },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
