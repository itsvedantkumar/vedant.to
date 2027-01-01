import { NextRequest, NextResponse, after } from 'next/server';
import {
  checkOrigin,
  checkOriginOrAbsent,
  jsonError,
  requireAdmin,
} from '@/lib/auth/guard';
import { signInAgainReason } from '@/lib/auth/enrollment';
import { clearGitHubCookies } from '@/lib/auth/keystatic-github';
import { notifySecurityEvent, requestContext } from '@/lib/auth/notify';
import { clearSessionCookie } from '@/lib/auth/session';
import {
  isRedisUnavailable,
  listCredentials,
  removeCredential,
} from '@/lib/webauthn/store';
import { credentialIdSchema, parseSearchParams } from '@/lib/validation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const NO_STORE = { 'Cache-Control': 'no-store' };

/** Enrolled devices. Never returns publicKey. */
export async function GET(req: NextRequest): Promise<NextResponse> {
  if (!checkOriginOrAbsent(req)) return jsonError(403, 'bad origin');

  const auth = await requireAdmin(req);
  if (!auth.ok) return jsonError(auth.status, auth.error);

  try {
    const credentials = (await listCredentials()).map((c) => ({
      id: c.id,
      shortId: c.id.slice(0, 12),
      label: c.label,
      deviceType: c.deviceType,
      backedUp: c.backedUp,
      createdAt: c.createdAt,
      lastUsedAt: c.lastUsedAt,
      suspended: c.suspended ?? false,
    }));
    return NextResponse.json({ credentials }, { headers: NO_STORE });
  } catch (err) {
    if (isRedisUnavailable(err)) return jsonError(503, 'passkeys unavailable');
    return jsonError(503, 'unavailable');
  }
}

export async function DELETE(req: NextRequest): Promise<NextResponse> {
  if (!checkOrigin(req)) return jsonError(403, 'bad origin');

  const auth = await requireAdmin(req);
  if (!auth.ok) return jsonError(auth.status, auth.error);

  const signInAgain = signInAgainReason(auth);
  if (signInAgain) return jsonError(401, signInAgain);

  // base64url alphabet only: this value is interpolated into Redis keys and
  // into the alert email below.
  const parsed = parseSearchParams(req.nextUrl.searchParams, credentialIdSchema);
  if (!parsed.ok) return parsed.response;
  const { id } = parsed.data;

  try {
    // Only the enroll token may empty the set: with zero passkeys left, the
    // next enrollment needs the token anyway (see lib/auth/enrollment.ts).
    const result = await removeCredential(id, auth.via === 'token');
    if (result === 'missing') return jsonError(404, 'no such credential');
    if (result === 'last') {
      return jsonError(409, 'removing the last passkey requires KEYSTATIC_ENROLL_TOKEN');
    }

    // Sent after the response so mail never delays it.
    const alert = `A passkey was removed from /keystatic.\n\nid: ${id.slice(0, 12)}\n${requestContext(req)}`;
    after(() => notifySecurityEvent('a passkey was removed', alert));
    // The removal revoked every session, the caller's included (one script in
    // removeCredential). Clearing the cookie sends this browser back to the
    // login page instead of leaving it a cookie the page gate still accepts;
    // the editor's GitHub sign-in ends with it.
    const res = NextResponse.json({ ok: true }, { headers: NO_STORE });
    for (const cookie of [clearSessionCookie(), ...clearGitHubCookies()]) {
      res.headers.append('Set-Cookie', cookie);
    }
    return res;
  } catch (err) {
    if (isRedisUnavailable(err)) return jsonError(503, 'passkeys unavailable');
    return jsonError(503, 'unavailable');
  }
}
