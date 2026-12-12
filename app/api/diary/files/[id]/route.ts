import { NextRequest, NextResponse } from 'next/server';
import {
  diaryError,
  diaryJson,
  diaryUnavailable,
  requireDiaryAccess,
} from '@/lib/diary/guard';
import { photoStorage, readCapped, storeSealed } from '@/lib/diary/photos';
import { OWNER_UPLOADER } from '@/lib/diary/store';
import {
  DIARY_PHOTO_UPLOAD_MAX,
  diaryIdSchema,
  diaryOwnerFileQuerySchema,
  parseInput,
  parseSearchParams,
} from '@/lib/validation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

/** The smallest sealed file: a 12-byte iv and a 16-byte tag around one byte. */
const SEALED_MIN = 29;

/** Each refusal storeSealed gives, as the page is told it. */
const REFUSED = {
  exists: [409, 'exists'],
  full: [409, 'no room'],
  budget: [429, 'daily storage budget used up'],
  uninitialized: [409, 'not set up'],
  storage: [503, 'could not store the file'],
} as const;

/**
 * The owner's sealed upload: one video part (`t` video/mp4 or video/webm) or
 * a video's first frame (`t` image/jpeg, with its `w` and `h`), sealed in the
 * browser under the data key and bound to this id (videoAad or photoAad), at
 * most 4 MiB. Only the open page can send one: the diary session, its exact
 * origin, an octet-stream body no form can send, and the manage proof. It is
 * stored pending, as an agent's file is, under the owner's own daily budget,
 * until the entry that lists it claims it (POST /api/diary/entries). A taken
 * id is refused before anything is written, so nothing stored is ever
 * overwritten.
 */
export async function PUT(req: NextRequest, { params }: Context): Promise<NextResponse> {
  const auth = await requireDiaryAccess(req, {
    body: DIARY_PHOTO_UPLOAD_MAX,
    bytes: true,
    manage: true,
  });
  if (!auth.ok) return auth.response;
  const id = parseInput((await params).id, diaryIdSchema, { includeIssues: false });
  if (!id.ok) return id.response;
  const query = parseSearchParams(req.nextUrl.searchParams, diaryOwnerFileQuerySchema, {
    includeIssues: false,
  });
  if (!query.ok) return query.response;
  const storage = photoStorage();
  if (!storage) return diaryError(503, 'video unavailable');

  const body = await readCapped(req.body, DIARY_PHOTO_UPLOAD_MAX);
  if (!body) return diaryJson({ error: 'too large' }, 413, auth.refresh);
  if (body.length < SEALED_MIN)
    return diaryJson({ error: 'too small' }, 400, auth.refresh);

  const { t, w, h } = query.data;
  const file =
    t === 'image/jpeg'
      ? { id: id.data, body, t, w, h }
      : { id: id.data, body, t, w: 0, h: 0, k: 'v' as const };
  try {
    const stored = await storeSealed(storage, file, OWNER_UPLOADER);
    if (stored.ok) return diaryJson({ ok: true }, 201, auth.refresh);
    const [status, error] = REFUSED[stored.why];
    return diaryJson({ error }, status, auth.refresh);
  } catch (err) {
    return diaryUnavailable(err);
  }
}
