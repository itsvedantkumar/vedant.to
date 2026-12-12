import { NextRequest, NextResponse } from 'next/server';
import { mediaGet } from '@/lib/diary/media-route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

/** One video part's encrypted bytes for the page; lib/diary/media-route.ts. */
export async function GET(req: NextRequest, { params }: Context): Promise<NextResponse> {
  return mediaGet(req, (await params).id, 'video');
}
