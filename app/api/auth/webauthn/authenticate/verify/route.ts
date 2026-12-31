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
  SESSION_TTL_SEC,
  clearChallengeCookie,
  sessionCookie,
  signOwnerMark,
  signSession,
} from '@/lib/auth/session';
import { limitByIP, makeRatelimit } from '@/lib/ratelimit';
import { ASSERTION_FAILED, verifyPasskeyAssertion } from '@/lib/webauthn/assertion';
import { getRelyingParty } from '@/lib/webauthn/config';
import { recordOwnerAddress } from '@/lib/visitors/owner';
import { burnChallenge, getSessionEpoch, isRedisUnavailable } from '@/lib/webauthn/store';
import { authenticationResponseSchema, parseJson } from '@/lib/validation';
import { challengeNonce } from '../../challenge';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const GENERIC = ASSERTION_FAILED;

// Capped per IP before the challenge is spent, as in the diary's unlock/verify.
// Its own bucket, so asking for options leaves it whole.
const ratelimit = makeRatelimit('keystatic:wa-verify', 30, '10 m');

export async function POST(req: NextRequest): Promise<NextResponse> {
  if (!checkOrigin(req)) return jsonError(403, 'bad origin');
  if (!checkContentType(req)) return jsonError(415, 'expected application/json');

  const secret = sessionSecret();
  if (!secret) return jsonError(503, 'auth misconfigured');

  const nonce = challengeNonce(req);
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
    if (!(await limitByIP(ratelimit, req))) return failed(429, 'too many attempts');

    // Atomic read+delete — a replayed assertion finds no challenge. A diary
    // challenge is refused here, as a CMS one is by the diary.
    const challenge = await burnChallenge(nonce);
    if (!challenge || challenge.kind !== 'auth') return failed(400);

    // Read before the passkey is checked, so a removal or logout that lands
    // during this login leaves its session under the epoch it ended
    // (requireAdmin compares the two).
    const ep = await getSessionEpoch();
    const result = await verifyPasskeyAssertion({
      response,
      expectedChallenge: challenge.challenge,
      rp: getRelyingParty(req),
    });
    if (!result.ok) return failed(result.status, result.error);

    const token = await signSession(
      { m: 'passkey', cid: result.credentialId, ep },
      secret
    );
    const headers: [string, string][] = [
      ['Set-Cookie', sessionCookie(token, SESSION_TTL_SEC)],
      ['Set-Cookie', clearChallengeCookie()],
      ['Cache-Control', 'no-store'],
    ];
    // Marks this browser as the owner's with a signed mark, so its visits are
    // labelled `you` (lib/visitors/stamp.ts) until it signs out. Only the real
    // admin host: the cookie's Domain is the site's, which no preview or local
    // host may set. The address the platform saw is noted too: other browsers
    // on it are tagged `your wifi` (lib/visitors/owner.ts).
    if (isAdminHost(req.headers.get('host'))) {
      headers.push(['Set-Cookie', ownerCookie(await signOwnerMark(secret))]);
      await recordOwnerAddress(req);
    }
    return NextResponse.json({ ok: true }, { headers });
  } catch (err) {
    if (isRedisUnavailable(err)) return jsonError(503, 'passkeys unavailable');
    return jsonError(503, 'authentication unavailable');
  }
}
