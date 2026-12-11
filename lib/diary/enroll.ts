/**
 * Who may add a diary passkey (docs/diary.md, "Passkeys"), shared by
 * /api/diary/enroll/{options,verify}. Node runtime only.
 *
 * - Before the diary exists: a one-time setup code minted on the site by a CMS
 *   session (app/api/auth/diary-setup). Not only for the very first passkey:
 *   one that could not create the diary (no PRF output at its first unlock)
 *   must not leave the owner stuck, so a fresh code works until the diary does;
 *   its passkey replaces every one made before (lib/diary/credentials.ts).
 * - Every later one: a diary session whose passkey unlock is at most
 *   FRESH_UNLOCK_SEC old, and the manage proof (lib/diary/guard.ts), so a
 *   stolen session cookie cannot add a passkey of its own.
 */

import type { NextResponse } from 'next/server';
import { FRESH_UNLOCK_SEC, setupCodeValid } from '@/lib/diary/credentials';
import {
  diaryError,
  diaryJson,
  requireDiaryProof,
  requireDiarySession,
} from '@/lib/diary/guard';
import { diaryCreated } from '@/lib/diary/store';

type Req = Parameters<typeof requireDiarySession>[0];

export type EnrollAuth =
  | { ok: true; via: 'setup' | 'session'; refresh: string | null }
  | { ok: false; response: NextResponse };

/**
 * Checks the setup code without using it up (the verify route burns it once
 * the registration is proven), or the session's unlock time and the manage
 * proof. Store errors propagate to the caller's 503.
 */
export async function authorizeEnroll(
  req: Req,
  setup: string | undefined
): Promise<EnrollAuth> {
  if (setup !== undefined) {
    if (await diaryCreated()) {
      return { ok: false, response: diaryError(409, 'diary already set up') };
    }
    if (!(await setupCodeValid(setup))) {
      return { ok: false, response: diaryError(401, 'setup code expired') };
    }
    return { ok: true, via: 'setup', refresh: null };
  }
  const auth = await requireDiarySession(req);
  if (!auth.ok) return auth;
  if (Math.floor(Date.now() / 1000) - auth.session.auth > FRESH_UNLOCK_SEC) {
    return {
      ok: false,
      response: diaryJson({ error: 'unlock again' }, 401, auth.refresh),
    };
  }
  const refused = await requireDiaryProof(req);
  if (refused) return { ok: false, response: refused };
  return { ok: true, via: 'session', refresh: auth.refresh };
}

/** What the passkeys list calls a new passkey: the kind of device it was made on. */
export function deviceLabel(userAgent: string | null): string {
  const ua = userAgent ?? '';
  if (/iPhone/.test(ua)) return 'iphone';
  if (/iPad/.test(ua)) return 'ipad';
  if (/Android/.test(ua)) return 'android';
  if (/Macintosh|Mac OS X/.test(ua)) return 'mac';
  if (/Windows/.test(ua)) return 'windows';
  if (/Linux|CrOS/.test(ua)) return 'linux';
  return 'passkey';
}
