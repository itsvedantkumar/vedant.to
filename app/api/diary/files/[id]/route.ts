import { NextRequest, NextResponse } from 'next/server';
import {
  diaryError,
  diaryJson,
  diaryUnavailable,
  requireDiaryAccess,
} from '@/lib/diary/guard';
import {
  discardPending,
  FILE_SLOT_KEEP_MS,
  photoStorage,
  readCapped,
  reserveSealed,
  storeSealed,
} from '@/lib/diary/photos';
import { OWNER_UPLOADER, pendingPhoto } from '@/lib/diary/store';
import {
  DIARY_PHOTO_UPLOAD_MAX,
  diaryIdSchema,
  diaryOwnerFileQuerySchema,
  diaryOwnerFileSlotBodySchema,
  parseInput,
  parseJson,
  parseSearchParams,
} from '@/lib/validation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

/** The smallest sealed file: a 12-byte iv and a 16-byte tag around one byte. */
const SEALED_MIN = 29;

/** Each refusal storeSealed and reserveSealed give, as the page is told it. */
const REFUSED = {
  exists: [409, 'exists'],
  full: [409, 'no room'],
  budget: [429, 'daily storage budget used up'],
  // Only for an agent's connection, which this route never names.
  gone: [404, 'not found'],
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

/** The most a slot request's JSON body may be, in bytes. */
const SLOT_BODY_MAX = 200;

/** The headers the page sends with a slot's PUT: both are signed into its link. */
const SLOT_HEADERS = { 'Content-Type': 'application/octet-stream', 'If-None-Match': '*' };

/**
 * A slot for the owner's sealed upload, so its bytes go from the page straight
 * to storage: the same file as PUT takes (a video part, or a first frame with
 * its `w` and `h`), named by its exact sealed length `b`. The same checks as
 * PUT, a JSON body in place of the bytes. The file is reserved pending at
 * once and charged in full against the cap and the owner's daily budget
 * (reserveSealed), then the answer is a link that writes exactly `b` bytes to
 * this one id, once, for FILE_SLOT_SEC, with the headers the page must send.
 * A taken id is refused before any link exists. Whether the bytes arrived is
 * checked when an entry claims the file (POST /api/diary/entries).
 */
export async function POST(req: NextRequest, { params }: Context): Promise<NextResponse> {
  const auth = await requireDiaryAccess(req, { body: SLOT_BODY_MAX, manage: true });
  if (!auth.ok) return auth.response;
  const id = parseInput((await params).id, diaryIdSchema, { includeIssues: false });
  if (!id.ok) return id.response;
  const parsed = await parseJson(req, diaryOwnerFileSlotBodySchema, {
    invalid: { includeIssues: false },
  });
  if (!parsed.ok) return parsed.response;
  const storage = photoStorage();
  if (!storage) return diaryError(503, 'video unavailable');

  const { t, w, h, b } = parsed.data;
  const file =
    t === 'image/jpeg'
      ? { id: id.data, b, t, w, h }
      : { id: id.data, b, t, w: 0, h: 0, k: 'v' as const };
  try {
    const slot = await reserveSealed(storage, file, OWNER_UPLOADER);
    if (slot.ok) {
      return diaryJson({ url: slot.url, headers: SLOT_HEADERS }, 201, auth.refresh);
    }
    const [status, error] = REFUSED[slot.why];
    return diaryJson({ error }, status, auth.refresh);
  } catch (err) {
    return diaryUnavailable(err);
  }
}

/**
 * Drops the owner's pending upload `id`, as when its slot's write failed and
 * the page sends the file another way: its record, byte count and budget,
 * then its object (discardPending). One given less than FILE_SLOT_KEEP_MS
 * ago is left pending and counted, as its link may still write: the purge of
 * expired uploads deletes it, and whatever a late write put there, after the
 * hour. A file an entry claimed, another uploader's, or an unknown id is left
 * alone, and so is any file when Redis cannot be read (logged, as
 * discardPending logs its failures); the answer is 204 either way.
 */
export async function DELETE(
  req: NextRequest,
  { params }: Context
): Promise<NextResponse> {
  const auth = await requireDiaryAccess(req, { manage: true });
  if (!auth.ok) return auth.response;
  const id = parseInput((await params).id, diaryIdSchema, { includeIssues: false });
  if (!id.ok) return id.response;
  const storage = photoStorage();
  if (!storage) return diaryError(503, 'video unavailable');

  // A record's `at` is fixed when its slot is given, and a taken id gets no
  // second slot, so the age read here is still its age when it is dropped.
  const pending = await pendingPhoto(id.data).catch(() => undefined);
  if (pending === undefined) console.error('[diary] discarding files failed');
  else if (!pending || Date.now() - pending.at >= FILE_SLOT_KEEP_MS) {
    await discardPending(storage, [id.data], OWNER_UPLOADER);
  }
  const res = new NextResponse(null, { status: 204 });
  res.headers.set('Cache-Control', 'no-store');
  if (auth.refresh) res.headers.append('Set-Cookie', auth.refresh);
  return res;
}
