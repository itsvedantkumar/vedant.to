import { generateRegistrationOptions } from '@simplewebauthn/server';
import { NextRequest, NextResponse } from 'next/server';
import {
  checkContentType,
  checkOrigin,
  enrollmentBlockedReason,
  jsonError,
  requireAdmin,
  sessionSecret,
} from '@/lib/auth/guard';
import { signInAgainReason } from '@/lib/auth/enrollment';
import { CHALLENGE_TTL_SEC, challengeCookie } from '@/lib/auth/session';
import {
  WEBAUTHN_USER_DISPLAY_NAME,
  WEBAUTHN_USER_ID,
  WEBAUTHN_USER_NAME,
  getRelyingParty,
} from '@/lib/webauthn/config';
import {
  isRedisUnavailable,
  listCredentials,
  newNonce,
  putChallenge,
} from '@/lib/webauthn/store';
import { getIP } from '@/lib/request';
import { limitByIP, makeRatelimit } from '@/lib/ratelimit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ratelimit = makeRatelimit('keystatic:enroll', 5, '1 h');

export async function POST(req: NextRequest): Promise<NextResponse> {
  if (!checkOrigin(req)) return jsonError(403, 'bad origin');
  if (!checkContentType(req)) return jsonError(415, 'expected application/json');

  if (!sessionSecret()) return jsonError(503, 'auth misconfigured');

  // Guarded: an Upstash error thrown out here used to escape the handler as a
  // raw 500 instead of the 503 the rest of this route answers with. Stays ahead
  // of requireAdmin on purpose — this bucket meters unauthenticated callers too.
  try {
    if (!(await limitByIP(ratelimit, req))) return jsonError(429, 'too many attempts');
  } catch (err) {
    if (isRedisUnavailable(err)) return jsonError(503, 'passkeys unavailable');
    return jsonError(503, 'enrollment unavailable');
  }

  const auth = await requireAdmin(req);
  if (!auth.ok) return jsonError(auth.status, auth.error);

  try {
    const existing = await listCredentials();

    const blocked = enrollmentBlockedReason(auth, existing.length);
    if (blocked) return jsonError(403, blocked);
    const signInAgain = signInAgainReason(auth);
    if (signInAgain) return jsonError(401, signInAgain);

    const options = await generateRegistrationOptions({
      rpName: getRelyingParty(req).rpName,
      rpID: getRelyingParty(req).rpID,
      userID: WEBAUTHN_USER_ID,
      userName: WEBAUTHN_USER_NAME,
      userDisplayName: WEBAUTHN_USER_DISPLAY_NAME,
      // Attestation adds no value for a single self-hosted admin and leaks
      // device model information.
      attestationType: 'none',
      // Blocks re-registering an authenticator already enrolled — the browser
      // throws InvalidStateError, which the UI translates.
      excludeCredentials: existing.map((c) => ({
        id: c.id,
        transports: c.transports,
      })),
      authenticatorSelection: {
        // Discoverable, so login needs no username typed.
        residentKey: 'required',
        // Forces Touch ID / Face ID / PIN rather than mere presence.
        userVerification: 'required',
        // authenticatorAttachment deliberately unset so USB security keys work.
      },
    });

    const nonce = newNonce();
    await putChallenge(nonce, {
      kind: 'reg',
      challenge: options.challenge,
      ip: getIP(req),
    });

    // A token caller gets no session cookie: the token enrolls a device, and
    // that device is what logs in.
    return NextResponse.json(options, {
      headers: {
        'Set-Cookie': challengeCookie(nonce, CHALLENGE_TTL_SEC),
        'Cache-Control': 'no-store',
      },
    });
  } catch (err) {
    if (isRedisUnavailable(err)) return jsonError(503, 'passkeys unavailable');
    return jsonError(503, 'enrollment unavailable');
  }
}
