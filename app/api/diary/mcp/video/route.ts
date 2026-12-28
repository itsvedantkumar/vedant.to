import { NextRequest, NextResponse } from 'next/server';
import { agentUpload, bearerToken } from '@/lib/diary/agent';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * One piece of a video for clients that send headers: the agent token as
 * `Authorization: Bearer <id>.<secret>` (lib/diary/agent.ts agentUpload).
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  return agentUpload(req, bearerToken(req), 'video');
}
