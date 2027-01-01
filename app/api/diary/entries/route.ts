import { NextRequest, NextResponse } from 'next/server';
import {
  diaryError,
  diaryJson,
  diaryUnavailable,
  requireDiaryAccess,
} from '@/lib/diary/guard';
import { missingFiles, photoStorage } from '@/lib/diary/photos';
import { addEntry, fileSizes, listTimeline } from '@/lib/diary/store';
import {
  DIARY_BODY_MAX,
  diaryEntryCreateBodySchema,
  diaryTimelineQuerySchema,
  parseJson,
  parseSearchParams,
} from '@/lib/validation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * A page of the timeline, newest first: sealed entries dated before `before`
 * (ms, exclusive). `next` is the `before` of the following page, null on the
 * last one.
 */
export async function GET(req: NextRequest): Promise<NextResponse> {
  const auth = await requireDiaryAccess(req, { read: true });
  if (!auth.ok) return auth.response;
  const query = parseSearchParams(req.nextUrl.searchParams, diaryTimelineQuerySchema, {
    includeIssues: false,
  });
  if (!query.ok) return query.response;

  try {
    const { entries, next } = await listTimeline(query.data);
    return diaryJson({ entries, next }, 200, auth.refresh);
  } catch (err) {
    return diaryUnavailable(err);
  }
}

/** Each refusal addEntry gives, as the page is told it. */
const REFUSED = {
  exists: [409, 'exists'],
  'photo-gone': [409, 'files expired'],
  full: [409, 'diary full'],
  busy: [409, 'busy'],
  'too-long': [413, 'too large'],
  // Only for an agent's connection, which this route never names.
  gone: [404, 'not found'],
  uninitialized: [409, 'not set up'],
} as const;

/**
 * The owner's sealed entry, made in the browser (the record page): its
 * ciphertext, bound to its id, and the files it claims in order, each
 * uploaded pending through PUT /api/diary/files/<id> or written to storage
 * through a slot (POST /api/diary/files/<id>). Needs the manage proof. Each
 * file's object must be in storage at exactly the size its record holds,
 * else nothing is claimed (`files expired`, as for a file no longer pending,
 * and the page sends them all again): a slot's bytes may never have arrived.
 * Agents' entries do not come through here: the server wrote their files
 * itself before it answered their upload. Its instant is the time it names,
 * or the server's now when it names a later one: a fast device clock never
 * pins an entry above the rest, and a recording saved days after a failed
 * upload keeps its real time.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  const auth = await requireDiaryAccess(req, { body: DIARY_BODY_MAX, manage: true });
  if (!auth.ok) return auth.response;
  const parsed = await parseJson(req, diaryEntryCreateBodySchema, {
    invalid: { includeIssues: false },
  });
  if (!parsed.ok) return parsed.response;

  const { id, iv, ct, a, files } = parsed.data;
  const storage = photoStorage();
  if (!storage) return diaryError(503, 'video unavailable');
  try {
    const sizes = await fileSizes(files);
    const known = files.flatMap((file, i) => {
      const b = sizes[i];
      return b === null ? [] : [{ id: file, b }];
    });
    if (known.length < files.length || (await missingFiles(storage, known)).length > 0) {
      return diaryJson({ error: REFUSED['photo-gone'][1] }, 409, auth.refresh);
    }
    const result = await addEntry(id, Math.min(a, Date.now()), { iv, ct }, files);
    if (result === 'added') return diaryJson({ ok: true }, 201, auth.refresh);
    const [status, error] = REFUSED[result];
    return diaryJson({ error }, status, auth.refresh);
  } catch (err) {
    return diaryUnavailable(err);
  }
}
