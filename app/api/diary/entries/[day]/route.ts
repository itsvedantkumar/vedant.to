import { NextRequest, NextResponse } from 'next/server';
import { diaryJson, diaryUnavailable, requireDiaryAccess } from '@/lib/diary/guard';
import { getEntry, saveEntry } from '@/lib/diary/store';
import {
  DIARY_BODY_MAX,
  diaryDaySchema,
  diaryEntryBodySchema,
  parseInput,
  parseJson,
} from '@/lib/validation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ day: string }> };

/** One day's sealed page, or 404 when the day has none yet. */
export async function GET(req: NextRequest, { params }: Context): Promise<NextResponse> {
  const auth = await requireDiaryAccess(req, { read: true });
  if (!auth.ok) return auth.response;
  const day = parseInput((await params).day, diaryDaySchema, { includeIssues: false });
  if (!day.ok) return day.response;

  try {
    const entry = await getEntry(day.data);
    return entry
      ? diaryJson(entry, 200, auth.refresh)
      : diaryJson({ error: 'no page' }, 404, auth.refresh);
  } catch (err) {
    return diaryUnavailable(err);
  }
}

/**
 * Saves a day's sealed page if nobody saved it since `base`; otherwise 409
 * with the current revision, and nothing changes. There is no DELETE: a page
 * emptied in the editor is saved empty.
 */
export async function PUT(req: NextRequest, { params }: Context): Promise<NextResponse> {
  const auth = await requireDiaryAccess(req, { body: DIARY_BODY_MAX });
  if (!auth.ok) return auth.response;
  const day = parseInput((await params).day, diaryDaySchema, { includeIssues: false });
  if (!day.ok) return day.response;
  const parsed = await parseJson(req, diaryEntryBodySchema, {
    invalid: { includeIssues: false },
  });
  if (!parsed.ok) return parsed.response;

  const { base, iv, ct, preview } = parsed.data;
  try {
    const result = await saveEntry(day.data, base, { iv, ct }, preview);
    return result.ok
      ? diaryJson({ n: result.n, u: result.u }, 200, auth.refresh)
      : diaryJson({ error: 'changed', n: result.current }, 409, auth.refresh);
  } catch (err) {
    return diaryUnavailable(err);
  }
}
