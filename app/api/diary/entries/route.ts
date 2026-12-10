import { NextRequest, NextResponse } from 'next/server';
import { diaryJson, diaryUnavailable, requireDiaryAccess } from '@/lib/diary/guard';
import { listIndex } from '@/lib/diary/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Every day with a page, newest first, with its sealed preview. */
export async function GET(req: NextRequest): Promise<NextResponse> {
  const auth = await requireDiaryAccess(req, { read: true });
  if (!auth.ok) return auth.response;
  try {
    return diaryJson({ days: await listIndex() }, 200, auth.refresh);
  } catch (err) {
    return diaryUnavailable(err);
  }
}
