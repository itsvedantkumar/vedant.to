import { NextRequest, NextResponse } from 'next/server';
import {
  diaryError,
  diaryJson,
  diaryUnavailable,
  requireDiaryAccess,
} from '@/lib/diary/guard';
import { photoStorage, readPhotoObject } from '@/lib/diary/photos';
import { isAudioType } from '@/lib/diary/schema';
import { livePhoto } from '@/lib/diary/store';
import { diaryIdSchema, parseInput } from '@/lib/validation';

/**
 * One photo or audio file's encrypted bytes (`iv || ciphertext`,
 * lib/diary/crypto.mjs sealBytes), streamed from R2 for the page to decrypt.
 * Read access, like the timeline. A file that is unknown, still pending, in
 * the trash or of the other kind is 404: the photo route never serves audio,
 * nor the audio route a photo.
 */
export async function mediaGet(
  req: NextRequest,
  rawId: string,
  kind: 'photo' | 'audio'
): Promise<NextResponse> {
  const auth = await requireDiaryAccess(req, { read: true });
  if (!auth.ok) return auth.response;
  const id = parseInput(rawId, diaryIdSchema, { includeIssues: false });
  if (!id.ok) return id.response;
  const storage = photoStorage();
  if (!storage)
    return diaryError(503, kind === 'photo' ? 'photos unavailable' : 'audio unavailable');

  try {
    const record = await livePhoto(id.data);
    const object =
      record &&
      isAudioType(record.t) === (kind === 'audio') &&
      (await readPhotoObject(storage, id.data));
    if (!object) return diaryJson({ error: `no ${kind}` }, 404, auth.refresh);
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
