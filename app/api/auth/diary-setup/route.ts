import { NextRequest, NextResponse } from 'next/server';
import {
  checkContentType,
  checkOrigin,
  jsonError,
  requireAdmin,
  sessionSecret,
} from '@/lib/auth/guard';
import { DIARY_URL } from '@/lib/constants';
import { SETUP_TTL_SEC, newSetupCode, putSetupCode } from '@/lib/diary/credentials';
import { DIARY_DEV_HOST } from '@/lib/diary/headers.mjs';
import { diaryOrigin } from '@/lib/diary/host';
import { diaryCreated } from '@/lib/diary/store';
import { runtimeEnv } from '@/lib/env';
import { limitByIP, makeRatelimit } from '@/lib/ratelimit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ratelimit = makeRatelimit('diary-setup', 5, '1 h');

/**
 * The diary's origin as the owner's browser reaches it: DIARY_URL in
 * production, diary.localhost on this request's port elsewhere.
 */
function diaryUrlFor(req: NextRequest): string {
  if (runtimeEnv().VERCEL_ENV === 'production') return DIARY_URL;
  const port = /:(\d{1,5})$/.exec(req.headers.get('host') ?? '')?.[1];
  return `http://${DIARY_DEV_HOST}${port ? `:${port}` : ''}`;
}

/**
 * Mints the one-time code that lets the diary take its first passkey
 * (docs/diary.md, "Passkeys"). Site host only, CMS session cookie only: the
 * enroll token, which exists to recover the CMS, never sets up the diary.
 * Refused once the diary exists (its first unlock created it); until then a
 * fresh code may set up again (its passkey replaces the one before), so a
 * first passkey that could not create the diary is never a dead end. Only
 * the code's SHA-256 is stored, for SETUP_TTL_SEC, with the epoch of the
 * session that minted it, so revoking that session ends the code too. The code
 * travels in the URL fragment, which no server or log sees.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  if (diaryOrigin(req)) return jsonError(404, 'not found');
  if (!checkOrigin(req)) return jsonError(403, 'bad origin');
  if (!checkContentType(req)) return jsonError(415, 'expected application/json');
  if (!sessionSecret()) return jsonError(503, 'auth misconfigured');
  if (req.headers.get('x-enroll-token') !== null) {
    return jsonError(401, 'unauthorized');
  }

  try {
    if (!(await limitByIP(ratelimit, req))) return jsonError(429, 'too many attempts');
    const auth = await requireAdmin(req);
    if (!auth.ok) return jsonError(auth.status, auth.error);
    if (await diaryCreated()) {
      return jsonError(409, 'diary already set up');
    }
    const code = newSetupCode();
    await putSetupCode(code, auth.session?.ep ?? 0);
    return NextResponse.json(
      { url: `${diaryUrlFor(req)}/#setup=${code}`, expiresIn: SETUP_TTL_SEC },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch {
    console.error('[diary-setup] store unavailable');
    return jsonError(503, 'diary setup unavailable');
  }
}
