import { NextRequest, NextResponse } from 'next/server';
import {
  diaryError,
  diaryJson,
  diaryUnavailable,
  requireDiaryAccess,
} from '@/lib/diary/guard';
import { FILE_LINK_SEC, photoStorage, readLink } from '@/lib/diary/photos';
import { liveFiles } from '@/lib/diary/store';
import { diaryFileLinksQuerySchema, parseSearchParams } from '@/lib/validation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Read links for the page: each live file of `ids` (a photo, audio file, video
 * part or poster) gets a link that reads its sealed bytes straight from R2 for
 * FILE_LINK_SEC, so the bytes skip this function. Read access, like the media
 * routes, which stay as the fallback. Ids that are unknown, pending or in the
 * trash are left out, as are all of them when R2's keys are not set. Kinds are
 * not checked: each file opens only under its own kind's label, and the bytes
 * are the same ciphertext the media routes give the same session.
 */
export async function GET(req: NextRequest): Promise<NextResponse> {
  const auth = await requireDiaryAccess(req, { read: true });
  if (!auth.ok) return auth.response;
  const query = parseSearchParams(req.nextUrl.searchParams, diaryFileLinksQuerySchema, {
    includeIssues: false,
  });
  if (!query.ok) return query.response;
  const storage = photoStorage();
  if (!storage) return diaryError(503, 'files unavailable');

  try {
    const now = new Date();
    const links: Record<string, string> = {};
    for (const id of await liveFiles(query.data.ids)) {
      const link = readLink(storage, id, now);
      if (link) links[id] = link;
    }
    return diaryJson({ links, ttl: FILE_LINK_SEC }, 200, auth.refresh);
  } catch (err) {
    return diaryUnavailable(err);
  }
}
