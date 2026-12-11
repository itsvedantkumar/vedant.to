import { NextRequest, NextResponse } from 'next/server';
import { sessionSecret } from '@/lib/auth/guard';
import { verifyDiaryAssertion } from '@/lib/diary/credentials';
import { credentialHash } from '@/lib/diary/crypto.mjs';
import {
  checkDiaryOrigin,
  diaryError,
  diaryJson,
  diaryUnavailable,
  isJsonRequest,
  isSecureOrigin,
  requireBodyLength,
  requireDiaryHost,
} from '@/lib/diary/guard';
import {
  DIARY_CHALLENGE_COOKIE,
  clearDiaryChallengeCookie,
  diarySessionCookie,
  signDiarySession,
} from '@/lib/diary/session';
import { getKeyWrap, getRecovery } from '@/lib/diary/store';
import { limitByIP, makeRatelimit } from '@/lib/ratelimit';
import { authenticationResponseSchema, parseJson } from '@/lib/validation';
import { ASSERTION_FAILED } from '@/lib/webauthn/assertion';
import { getDiaryRelyingParty } from '@/lib/webauthn/config';
import { burnChallenge, getSessionEpoch } from '@/lib/webauthn/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Each verify spends a challenge and a signature check; capped per IP before
// either, so a flood of assertions burns neither.
const ratelimit = makeRatelimit('diary-unlock-verify', 30, '10 m');

/**
 * Finishes a diary unlock with a diary passkey (lib/diary/credentials.ts; the
 * CMS's passkeys are never looked up). The assertion must be made on the
 * diary origin for the diary's rpID and a 'diary' challenge, burned on first
 * use. Mints the diary session only, never ks_session, and returns the
 * wrapped data key for this passkey: useless without the PRF output, which
 * stays in the browser.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  const offHost = requireDiaryHost(req);
  if (offHost) return offHost;
  if (!checkDiaryOrigin(req)) return diaryError(403, 'bad origin');
  if (!isJsonRequest(req)) return diaryError(415, 'expected application/json');
  const secret = sessionSecret();
  // An assertion's fields are capped at 64 KB each by the schema.
  const tooBig = requireBodyLength(req, 200_000);
  if (tooBig) return tooBig;
  const rp = getDiaryRelyingParty(req);
  if (!secret || !rp) return diaryError(503, 'diary misconfigured');

  const secure = isSecureOrigin(req);
  const failed = (status: number, error = ASSERTION_FAILED) => {
    const res = diaryError(status, error);
    res.headers.append('Set-Cookie', clearDiaryChallengeCookie(secure));
    return res;
  };

  const nonce = req.cookies.get(DIARY_CHALLENGE_COOKIE)?.value;
  if (!nonce) return failed(400);

  // Unknown extension outputs, the PRF result included, are stripped by the
  // schema; the browser removes it before sending (lib/diary/unlock.ts).
  const parsed = await parseJson(req, authenticationResponseSchema, {
    invalid: { error: ASSERTION_FAILED, includeIssues: false },
    malformedJson: { error: 'invalid body', includeIssues: false },
  });
  if (!parsed.ok) return parsed.response;

  try {
    if (!(await limitByIP(ratelimit, req))) return failed(429, 'too many attempts');
    const challenge = await burnChallenge(nonce);
    if (!challenge || challenge.kind !== 'diary') return failed(400);

    const result = await verifyDiaryAssertion({
      response: parsed.data,
      expectedChallenge: challenge.challenge,
      rp,
    });
    if (!result.ok) return failed(result.status, result.error);

    const cid = await credentialHash(result.credentialId);
    const [ep, recovery, wrap] = await Promise.all([
      getSessionEpoch(),
      getRecovery(),
      getKeyWrap(cid),
    ]);
    const session = await signDiarySession(
      { cid, ep, auth: Math.floor(Date.now() / 1000) },
      secret
    );
    const res = diaryJson({
      ok: true,
      credential: cid,
      initialized: recovery !== null,
      wrap,
    });
    res.headers.append(
      'Set-Cookie',
      diarySessionCookie(session.value, session.maxAge, secure)
    );
    res.headers.append('Set-Cookie', clearDiaryChallengeCookie(secure));
    return res;
  } catch (err) {
    return diaryUnavailable(err);
  }
}
