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

const UNAVAILABLE = {
  photo: 'photos unavailable',
  audio: 'audio unavailable',
  video: 'video unavailable',
} as const;

/**
 * One photo, audio file or video part's encrypted bytes (`iv || ciphertext`,
 * lib/diary/crypto.mjs sealBytes), streamed from R2 for the page to decrypt.
 * Read access, like the timeline. A file that is unknown, still pending, in
 * the trash or of another kind is 404: each route serves its own kind only
 * (a video part is the record marked `k: "v"`, whatever its type).
 */
export async function mediaGet(
  req: NextRequest,
  rawId: string,
  kind: 'photo' | 'audio' | 'video'
): Promise<NextResponse> {
  const auth = await requireDiaryAccess(req, { read: true });
  if (!auth.ok) return auth.response;
  const id = parseInput(rawId, diaryIdSchema, { includeIssues: false });
  if (!id.ok) return id.response;
  const storage = photoStorage();
  if (!storage) return diaryError(503, UNAVAILABLE[kind]);

  try {
    const record = await livePhoto(id.data);
    const recordKind =
      record && (record.k === 'v' ? 'video' : isAudioType(record.t) ? 'audio' : 'photo');
    const object = recordKind === kind && (await readPhotoObject(storage, id.data));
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
