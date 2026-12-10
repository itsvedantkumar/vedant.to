import { generateAuthenticationOptions } from '@simplewebauthn/server';
import { NextRequest, NextResponse } from 'next/server';
import { sessionSecret } from '@/lib/auth/guard';
import {
  checkDiaryOrigin,
  diaryError,
  diaryJson,
  diaryUnavailable,
  isSecureOrigin,
  requireDiaryHost,
} from '@/lib/diary/guard';
import { diaryChallengeCookie } from '@/lib/diary/session';
import { getIP } from '@/lib/request';
import { limitByIP, makeRatelimit } from '@/lib/ratelimit';
import { getDiaryRelyingParty } from '@/lib/webauthn/config';
import { countCredentials, newNonce, putChallenge } from '@/lib/webauthn/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Passkey attempts are useless to an attacker without the passkey, so this
// bucket only caps the Upstash commands a stranger can spend.
const ratelimit = makeRatelimit('diary-unlock', 30, '10 m');

/**
 * Starts a diary unlock: a fresh challenge bound to the diary (kind 'diary',
 * so the CMS login refuses it) and its nonce in a host-only cookie. The PRF
 * extension is added by the browser, which alone ever sees its output.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  const offHost = requireDiaryHost(req);
  if (offHost) return offHost;
  if (!checkDiaryOrigin(req)) return diaryError(403, 'bad origin');
  if (!sessionSecret()) return diaryError(503, 'diary misconfigured');
  const rp = getDiaryRelyingParty(req);
  if (!rp) return diaryError(404, 'not found');

  try {
    if (!(await limitByIP(ratelimit, req))) return diaryError(429, 'too many attempts');
    if ((await countCredentials()) === 0) return diaryError(409, 'no passkeys enrolled');

    // No allowCredentials: passkeys are discoverable, so the browser picks and
    // a stranger learns nothing about which credentials exist.
    const options = await generateAuthenticationOptions({
      rpID: rp.rpID,
      userVerification: 'required',
    });
    const nonce = newNonce();
    await putChallenge(nonce, {
      kind: 'diary',
      challenge: options.challenge,
      ip: getIP(req),
    });

    const res = diaryJson(options);
    res.headers.append('Set-Cookie', diaryChallengeCookie(nonce, isSecureOrigin(req)));
    return res;
  } catch (err) {
    return diaryUnavailable(err);
  }
}
