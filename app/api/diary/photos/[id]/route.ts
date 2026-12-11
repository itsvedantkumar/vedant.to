import { NextRequest, NextResponse } from 'next/server';
import {
  diaryError,
  diaryJson,
  diaryUnavailable,
  requireDiaryAccess,
} from '@/lib/diary/guard';
import { photoStorage, readPhotoObject } from '@/lib/diary/photos';
import { livePhoto } from '@/lib/diary/store';
import { diaryIdSchema, parseInput } from '@/lib/validation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

/**
 * One photo's encrypted bytes (`iv || ciphertext`, lib/diary/crypto.mjs
 * sealBytes), streamed from R2 for the page to decrypt. Read access, like the
 * timeline. A photo that is unknown, still pending or in the trash is 404.
 */
export async function GET(req: NextRequest, { params }: Context): Promise<NextResponse> {
  const auth = await requireDiaryAccess(req, { read: true });
  if (!auth.ok) return auth.response;
  const id = parseInput((await params).id, diaryIdSchema, { includeIssues: false });
  if (!id.ok) return id.response;
  const storage = photoStorage();
  if (!storage) return diaryError(503, 'photos unavailable');

  try {
    const object =
      (await livePhoto(id.data)) && (await readPhotoObject(storage, id.data));
    if (!object) return diaryJson({ error: 'no photo' }, 404, auth.refresh);
    const res = new NextResponse(object.body, {
      headers: {
        'Content-Type': 'application/octet-stream',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
    if (object.length !== null) res.headers.set('Content-Length', String(object.length));
    if (auth.refresh) res.headers.append('Set-Cookie', auth.refresh);
    return res;
  } catch (err) {
    return diaryUnavailable(err);
  }
}
