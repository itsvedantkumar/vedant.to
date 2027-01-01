import { verifyRegistrationResponse } from '@simplewebauthn/server';
import { NextRequest, NextResponse } from 'next/server';
import { sessionSecret } from '@/lib/auth/guard';
import { bytesToB64Url } from '@/lib/auth/session';
import { burnSetupCode, saveDiaryCredential } from '@/lib/diary/credentials';
import { authorizeEnroll, deviceLabel } from '@/lib/diary/enroll';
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
import { DIARY_CHALLENGE_COOKIE, clearDiaryChallengeCookie } from '@/lib/diary/session';
import { limitByIP, makeRatelimit } from '@/lib/ratelimit';
import {
  diaryCredentialRecordSchema,
  diaryEnrollVerifyBodySchema,
  parseJson,
} from '@/lib/validation';
import { getDiaryRelyingParty } from '@/lib/webauthn/config';
import { burnChallenge } from '@/lib/webauthn/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const FAILED = 'registration failed';

// Capped per IP before the challenge is spent, as in unlock/verify.
const ratelimit = makeRatelimit('diary-enroll-verify', 30, '10 m');

/**
 * Finishes adding a diary passkey. Authorised again here, not only at
 * /options. A passkey that cannot make PRF outputs is refused before
 * anything is saved or the setup code is used, so the owner can try again
 * and save it where PRF works; so is one whose record the store could not
 * read back. The setup code is used up atomically only
 * once the registration is proven. Mints no session: the page unlocks with
 * the new passkey next.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  const offHost = requireDiaryHost(req);
  if (offHost) return offHost;
  if (!checkDiaryOrigin(req)) return diaryError(403, 'bad origin');
  if (!isJsonRequest(req)) return diaryError(415, 'expected application/json');
  // A registration's fields are capped at 64 KB each by the schema.
  const tooBig = requireBodyLength(req, 200_000);
  if (tooBig) return tooBig;
  const rp = getDiaryRelyingParty(req);
  if (!sessionSecret() || !rp) return diaryError(503, 'diary misconfigured');

  const secure = isSecureOrigin(req);
  const done = (res: NextResponse) => {
    res.headers.append('Set-Cookie', clearDiaryChallengeCookie(secure));
    return res;
  };
  const nonce = req.cookies.get(DIARY_CHALLENGE_COOKIE)?.value;
  if (!nonce) return done(diaryError(400, FAILED));

  const parsed = await parseJson(req, diaryEnrollVerifyBodySchema, {
    invalid: { error: FAILED, includeIssues: false },
    malformedJson: { error: 'invalid body', includeIssues: false },
  });
  if (!parsed.ok) return parsed.response;
  const { setup, response } = parsed.data;

  try {
    if (!(await limitByIP(ratelimit, req))) {
      return done(diaryError(429, 'too many attempts'));
    }
    const challenge = await burnChallenge(nonce);
    if (!challenge || challenge.kind !== 'diary-reg')
      return done(diaryError(400, FAILED));

    const auth = await authorizeEnroll(req, setup);
    if (!auth.ok) return done(auth.response);
    const answer = (body: unknown, status: number) =>
      done(diaryJson(body, status, auth.refresh));

    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response,
        expectedChallenge: challenge.challenge,
        expectedOrigin: rp.origins,
        expectedRPID: rp.rpID,
        requireUserVerification: true,
      });
    } catch {
      return answer({ error: FAILED }, 400);
    }
    if (!verification.verified || !verification.registrationInfo) {
      return answer({ error: FAILED }, 400);
    }
    if (response.clientExtensionResults.prf?.enabled !== true) {
      return answer({ error: 'no prf' }, 400);
    }
    const { credential, credentialDeviceType, credentialBackedUp } =
      verification.registrationInfo;
    const record = diaryCredentialRecordSchema.safeParse({
      id: credential.id,
      publicKey: bytesToB64Url(credential.publicKey),
      counter: credential.counter,
      transports: credential.transports ?? response.response.transports,
      deviceType: credentialDeviceType,
      backedUp: credentialBackedUp,
      label: deviceLabel(req.headers.get('user-agent')),
      createdAt: Date.now(),
      prf: true,
    });
    if (!record.success) return answer({ error: FAILED }, 400);
    if (setup !== undefined && !(await burnSetupCode(setup))) {
      return answer({ error: 'setup code expired' }, 401);
    }
    const saved = await saveDiaryCredential(record.data, {
      first: auth.via === 'setup',
    });
    if (saved === 'saved') return answer({ ok: true, id: credential.id }, 201);
    const error =
      saved === 'exists'
        ? 'already added'
        : saved === 'diary-exists'
          ? 'diary already set up'
          : 'too many passkeys';
    return answer({ error }, 409);
  } catch (err) {
    return diaryUnavailable(err);
  }
}
