import { NextRequest, NextResponse } from 'next/server';
import { agentGet, agentPost } from '@/lib/diary/agent';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ token: string }> };

/**
 * The agent link, `<id>.<secret>` in the path: the one thing an agent needs
 * to read and write the diary (lib/diary/agent.ts).
 */
export async function POST(req: NextRequest, { params }: Context): Promise<NextResponse> {
  return agentPost(req, (await params).token, 'path');
}

/** Plain-text instructions for an agent holding the link. */
export async function GET(req: NextRequest, { params }: Context): Promise<NextResponse> {
  return agentGet(req, (await params).token, 'path');
}
