import { NextRequest, NextResponse } from 'next/server';
import { isAdminHost } from '@/lib/admin/host';
import { ownerCookie } from '@/lib/analytics';
import {
  checkContentType,
  checkOrigin,
  jsonError,
  sessionSecret,
} from '@/lib/auth/guard';
import {
  CHALLENGE_COOKIE,
  SESSION_TTL_SEC,
  clearChallengeCookie,
  sessionCookie,
  signSession,
} from '@/lib/auth/session';
import { ASSERTION_FAILED, verifyPasskeyAssertion } from '@/lib/webauthn/assertion';
import { getRelyingParty } from '@/lib/webauthn/config';
import { recordOwnerAddress } from '@/lib/visitors/owner';
import { burnChallenge, getSessionEpoch, isRedisUnavailable } from '@/lib/webauthn/store';
import { authenticationResponseSchema, parseJson } from '@/lib/validation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const GENERIC = ASSERTION_FAILED;

export async function POST(req: NextRequest): Promise<NextResponse> {
  if (!checkOrigin(req)) return jsonError(403, 'bad origin');
  if (!checkContentType(req)) return jsonError(415, 'expected application/json');

  const secret = sessionSecret();
  if (!secret) return jsonError(503, 'auth misconfigured');

  const nonce = req.cookies.get(CHALLENGE_COOKIE)?.value;
  if (!nonce) return jsonError(400, GENERIC);

  // GENERIC, and no issue list: the reason a body was rejected must not be
  // more informative than the reason an assertion was. The schema replaces the
  // old `as AuthenticationResponseJSON` cast — the library was previously
  // handed whatever the client sent, checked only for a truthy `id`.
  const parsed = await parseJson(req, authenticationResponseSchema, {
    invalid: { error: GENERIC, includeIssues: false },
    malformedJson: { error: 'invalid body', includeIssues: false },
  });
  if (!parsed.ok) return parsed.response;
  const response = parsed.data;

  const failed = (status: number, error = GENERIC) =>
    NextResponse.json(
      { error },
      { status, headers: { 'Set-Cookie': clearChallengeCookie() } }
    );

  try {
    // Atomic read+delete — a replayed assertion finds no challenge. A diary
    // challenge is refused here, as a CMS one is by the diary.
    const challenge = await burnChallenge(nonce);
    if (!challenge || challenge.kind !== 'auth') return failed(400);

    const result = await verifyPasskeyAssertion({
      response,
      expectedChallenge: challenge.challenge,
      rp: getRelyingParty(req),
    });
    if (!result.ok) return failed(result.status, result.error);

    // Minted under the current epoch, so the next logout or passkey removal
    // revokes it (requireAdmin compares the two).
    const ep = await getSessionEpoch();
    const token = await signSession(
      { m: 'passkey', cid: result.credentialId, ep },
      secret
    );
    const headers: [string, string][] = [
      ['Set-Cookie', sessionCookie(token, SESSION_TTL_SEC)],
      ['Set-Cookie', clearChallengeCookie()],
      ['Cache-Control', 'no-store'],
    ];
    // Marks this browser as the owner's so the site leaves its visits out of
    // analytics (lib/analytics.ts). Only the real admin host: the cookie's
    // Domain is the site's, which no preview or local host may set. Sign-out
    // does not clear it: the device is still the owner's. The address the
    // platform saw is noted too: "probably you" starts only from those
    // (lib/visitors/owner.ts), since anyone can set the cookie.
    if (isAdminHost(req.headers.get('host'))) {
      headers.push(['Set-Cookie', ownerCookie()]);
      await recordOwnerAddress(req);
    }
    return NextResponse.json({ ok: true }, { headers });
  } catch (err) {
    if (isRedisUnavailable(err)) return jsonError(503, 'passkeys unavailable');
    return jsonError(503, 'authentication unavailable');
  }
}
