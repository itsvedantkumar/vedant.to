import { generateRegistrationOptions } from '@simplewebauthn/server';
import { NextRequest, NextResponse } from 'next/server';
import { sessionSecret } from '@/lib/auth/guard';
import { listDiaryCredentials } from '@/lib/diary/credentials';
import { authorizeEnroll } from '@/lib/diary/enroll';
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
import { diaryChallengeCookie } from '@/lib/diary/session';
import { getIP } from '@/lib/request';
import { limitByIP, makeRatelimit } from '@/lib/ratelimit';
import {
  DIARY_PASSKEYS_MAX,
  diaryEnrollOptionsBodySchema,
  parseJson,
} from '@/lib/validation';
import {
  DIARY_USER_ID,
  DIARY_USER_NAME,
  getDiaryRelyingParty,
} from '@/lib/webauthn/config';
import { newNonce, putChallenge } from '@/lib/webauthn/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Caps what a stranger guessing setup codes can spend; 32 random bytes are
// not guessed in any case.
const ratelimit = makeRatelimit('diary-enroll', 10, '10 m');

/**
 * Starts adding a diary passkey: with a setup code for the first one, with a
 * freshly unlocked diary session for the rest (lib/diary/enroll.ts). The
 * challenge is kind 'diary-reg', so neither an unlock nor the CMS accepts it.
 * Asks for a discoverable passkey with user verification and the PRF
 * extension, which is what opens the diary.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  const offHost = requireDiaryHost(req);
  if (offHost) return offHost;
  if (!checkDiaryOrigin(req)) return diaryError(403, 'bad origin');
  if (!isJsonRequest(req)) return diaryError(415, 'expected application/json');
  const tooBig = requireBodyLength(req, 1024);
  if (tooBig) return tooBig;
  const rp = getDiaryRelyingParty(req);
  if (!sessionSecret() || !rp) return diaryError(503, 'diary misconfigured');

  const parsed = await parseJson(req, diaryEnrollOptionsBodySchema, {
    invalid: { includeIssues: false },
  });
  if (!parsed.ok) return parsed.response;

  try {
    if (!(await limitByIP(ratelimit, req))) return diaryError(429, 'too many attempts');
    const auth = await authorizeEnroll(req, parsed.data.setup);
    if (!auth.ok) return auth.response;

    const existing = await listDiaryCredentials();
    if (existing.length >= DIARY_PASSKEYS_MAX) {
      return diaryJson({ error: 'too many passkeys' }, 409, auth.refresh);
    }
    const options = await generateRegistrationOptions({
      rpName: rp.rpName,
      rpID: rp.rpID,
      userID: DIARY_USER_ID,
      userName: DIARY_USER_NAME,
      userDisplayName: DIARY_USER_NAME,
      attestationType: 'none',
      // The browser refuses to make a second passkey on a device that has one.
      // Not by setup code: the diary does not exist yet, so an earlier passkey
      // opens nothing, and the owner setting up again (it gave no PRF output)
      // must be able to replace it on the same device.
      excludeCredentials:
        auth.via === 'setup'
          ? []
          : existing.map((c) => ({ id: c.id, transports: c.transports })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    });
    const nonce = newNonce();
    await putChallenge(nonce, {
      kind: 'diary-reg',
      challenge: options.challenge,
      ip: getIP(req),
    });

    // `prf: {}` asks the authenticator whether it can make PRF outputs; its
    // answer (`prf.enabled`) decides whether the verify route saves it.
    const res = diaryJson(
      { ...options, extensions: { ...options.extensions, prf: {} } },
      200,
      auth.refresh
    );
    res.headers.append('Set-Cookie', diaryChallengeCookie(nonce, isSecureOrigin(req)));
    return res;
  } catch (err) {
    return diaryUnavailable(err);
  }
}
