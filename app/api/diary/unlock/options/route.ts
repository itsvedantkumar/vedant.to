import { generateAuthenticationOptions } from '@simplewebauthn/server';
import { NextRequest, NextResponse } from 'next/server';
import { sessionSecret } from '@/lib/auth/guard';
import { hasDiaryCredentials } from '@/lib/diary/credentials';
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
import { diaryUnlockOptionsBodySchema, parseJson } from '@/lib/validation';
import { getDiaryRelyingParty } from '@/lib/webauthn/config';
import { newNonce, putChallenge } from '@/lib/webauthn/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Passkey attempts are useless to an attacker without the passkey, so this
// bucket only caps the Upstash commands a stranger can spend.
const ratelimit = makeRatelimit('diary-unlock', 30, '10 m');

/**
 * Starts a diary unlock: a fresh challenge bound to the diary (kind 'diary',
 * so the CMS login refuses it) and its nonce in a host-only cookie. The PRF
 * extension is added by the browser, which alone ever sees its output.
 * `credential` limits the ceremony to one passkey: the page links a passkey
 * it just added with it.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  const offHost = requireDiaryHost(req);
  if (offHost) return offHost;
  if (!checkDiaryOrigin(req)) return diaryError(403, 'bad origin');
  if (!isJsonRequest(req)) return diaryError(415, 'expected application/json');
  const tooBig = requireBodyLength(req, 1024);
  if (tooBig) return tooBig;
  if (!sessionSecret()) return diaryError(503, 'diary misconfigured');
  const rp = getDiaryRelyingParty(req);
  if (!rp) return diaryError(404, 'not found');

  const parsed = await parseJson(req, diaryUnlockOptionsBodySchema, {
    invalid: { includeIssues: false },
  });
  if (!parsed.ok) return parsed.response;
  const { credential } = parsed.data;

  try {
    if (!(await limitByIP(ratelimit, req))) return diaryError(429, 'too many attempts');
    if (!(await hasDiaryCredentials())) return diaryError(409, 'no passkeys enrolled');

    // Otherwise no allowCredentials: passkeys are discoverable, so the
    // browser picks and a stranger learns nothing about which exist.
    const options = await generateAuthenticationOptions({
      rpID: rp.rpID,
      userVerification: 'required',
      ...(credential ? { allowCredentials: [{ id: credential }] } : {}),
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
