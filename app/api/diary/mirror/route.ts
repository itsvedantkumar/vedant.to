import { NextRequest, NextResponse } from 'next/server';
import {
  diaryError,
  diaryJson,
  diaryUnavailable,
  requireDiaryHost,
} from '@/lib/diary/guard';
import { mirrorDiary } from '@/lib/diary/mirror';
import { photoStorage } from '@/lib/diary/photos';
import { claimedPhotoIds } from '@/lib/diary/store';
import { diaryEnv } from '@/lib/env';
import { mirror } from '@/lib/mirror';
import { timingSafeEqual } from '@/lib/timing';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** How long one call starts copies for, leaving room under maxDuration. */
const COPY_MS = 40_000;

/**
 * The diary's second copy, called by the ops Worker after the nightly backup
 * (docs/ops.md): copies every export and every file an entry claims (live or
 * in the trash), ciphertext only, from the R2 backup bucket to the mirror
 * bucket, until COPY_MS has passed. The Worker calls again while files are
 * pending and the last call copied some.
 *
 * Same token as the backup; nothing reaches Redis, R2 or the mirror before it
 * matches. The response is counts and an error name only:
 * `{ files, copied, bytes, pending, failed, error }`.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  const offHost = requireDiaryHost(req);
  if (offHost) return offHost;

  let token: string | undefined;
  try {
    token = diaryEnv().DIARY_BACKUP_TOKEN;
  } catch {
    token = undefined;
  }
  const storage = photoStorage();
  if (!token || !storage || !mirror) return diaryError(503, 'mirror not configured');

  const sent = req.headers.get('authorization') ?? '';
  if (!sent.startsWith('Bearer ') || !timingSafeEqual(sent.slice(7), token)) {
    return diaryError(401, 'unauthorized');
  }

  try {
    const ids = await claimedPhotoIds();
    return diaryJson(await mirrorDiary(storage, mirror, ids, Date.now() + COPY_MS));
  } catch (err) {
    return diaryUnavailable(err);
  }
}
