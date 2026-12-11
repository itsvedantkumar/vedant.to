/**
 * Who may add a diary passkey (docs/diary.md, "Passkeys"), shared by
 * /api/diary/enroll/{options,verify}. Node runtime only.
 *
 * - The first passkey: a one-time setup code minted on the site by a CMS
 *   session (app/api/auth/diary-setup), and only while the diary has none.
 * - Every later one: a diary session whose passkey unlock is at most
 *   FRESH_UNLOCK_SEC old.
 */

import type { NextResponse } from 'next/server';
import {
  FRESH_UNLOCK_SEC,
  hasDiaryCredentials,
  setupCodeValid,
} from '@/lib/diary/credentials';
import { diaryError, diaryJson, requireDiarySession } from '@/lib/diary/guard';

type Req = Parameters<typeof requireDiarySession>[0];

export type EnrollAuth =
  | { ok: true; via: 'setup' | 'session'; refresh: string | null }
  | { ok: false; response: NextResponse };

/**
 * Checks the setup code without using it up (the verify route burns it once
 * the registration is proven), or the session's unlock time. Store errors
 * propagate to the caller's 503.
 */
export async function authorizeEnroll(
  req: Req,
  setup: string | undefined
): Promise<EnrollAuth> {
  if (setup !== undefined) {
    if (await hasDiaryCredentials()) {
      return { ok: false, response: diaryError(409, 'diary already has a passkey') };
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
