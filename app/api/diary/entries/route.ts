import { NextRequest, NextResponse } from 'next/server';
import { diaryJson, diaryUnavailable, requireDiaryAccess } from '@/lib/diary/guard';
import { listTimeline } from '@/lib/diary/store';
import { diaryTimelineQuerySchema, parseSearchParams } from '@/lib/validation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * A page of the timeline, newest first: sealed entries dated before `before`
 * (ms, exclusive). `more` when a full page came back, so the next page starts
 * at the last entry's `a`.
 */
export async function GET(req: NextRequest): Promise<NextResponse> {
  const auth = await requireDiaryAccess(req, { read: true });
  if (!auth.ok) return auth.response;
  const query = parseSearchParams(req.nextUrl.searchParams, diaryTimelineQuerySchema, {
    includeIssues: false,
  });
  if (!query.ok) return query.response;

  try {
    const entries = await listTimeline(query.data);
    return diaryJson(
      { entries, more: entries.length === query.data.limit },
      200,
      auth.refresh
    );
  } catch (err) {
    return diaryUnavailable(err);
  }
}
