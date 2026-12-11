import { NextRequest, NextResponse } from 'next/server';
import { agentGet, agentPost, bearerToken } from '@/lib/diary/agent';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * The agent endpoint for clients that send headers: the same token as
 * `Authorization: Bearer <id>.<secret>`, so it stays out of URLs and logs.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  return agentPost(req, bearerToken(req), 'header');
}

/** Plain-text instructions for an agent holding the token. */
export async function GET(req: NextRequest): Promise<NextResponse> {
  return agentGet(req, bearerToken(req), 'header');
}
