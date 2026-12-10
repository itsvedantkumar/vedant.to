import { NextRequest, NextResponse } from 'next/server';
import {
  checkDiaryOrigin,
  diaryError,
  diaryJson,
  isSecureOrigin,
  requireDiaryHost,
} from '@/lib/diary/guard';
import { clearDiarySessionCookie } from '@/lib/diary/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Locks the diary in this browser: clears the session cookie. It does not
 * bump the session epoch, which would also log the CMS out; the data key the
 * browser held is already gone by the time this is called.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  const offHost = requireDiaryHost(req);
  if (offHost) return offHost;
  if (!checkDiaryOrigin(req)) return diaryError(403, 'bad origin');
  const res = diaryJson({ ok: true });
  res.headers.append('Set-Cookie', clearDiarySessionCookie(isSecureOrigin(req)));
  return res;
}
