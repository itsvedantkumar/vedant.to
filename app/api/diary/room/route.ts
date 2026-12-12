import { NextRequest, NextResponse } from 'next/server';
import { diaryJson, diaryUnavailable, requireDiaryAccess } from '@/lib/diary/guard';
import { photoRoom } from '@/lib/diary/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * How much of the diary's file storage is used: the bytes of photos, audio
 * files and video parts pending or attached, and the cap. The record page
 * checks it before uploading a recording and says when storage is nearly full.
 */
export async function GET(req: NextRequest): Promise<NextResponse> {
  const auth = await requireDiaryAccess(req, { read: true });
  if (!auth.ok) return auth.response;
  try {
    return diaryJson(await photoRoom(), 200, auth.refresh);
  } catch (err) {
    return diaryUnavailable(err);
  }
}
