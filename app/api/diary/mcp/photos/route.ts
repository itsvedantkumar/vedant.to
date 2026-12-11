import { NextRequest, NextResponse } from 'next/server';
import { agentPhotoPost, bearerToken } from '@/lib/diary/agent';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * A photo upload for clients that send headers: the agent token as
 * `Authorization: Bearer <id>.<secret>` (lib/diary/agent.ts agentPhotoPost).
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  return agentPhotoPost(req, bearerToken(req));
}
