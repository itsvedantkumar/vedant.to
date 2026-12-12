import { NextRequest, NextResponse } from 'next/server';
import { agentUpload } from '@/lib/diary/agent';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ token: string }> };

/**
 * A photo upload under the agent link, `<id>.<secret>` in the path: raw image
 * bytes in, a pending photo id out (lib/diary/agent.ts agentUpload).
 */
export async function POST(req: NextRequest, { params }: Context): Promise<NextResponse> {
  return agentUpload(req, (await params).token, 'photo');
}
