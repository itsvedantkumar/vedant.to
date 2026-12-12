import { NextRequest, NextResponse } from 'next/server';
import { agentUpload } from '@/lib/diary/agent';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ token: string }> };

/**
 * An audio upload under the agent link, `<id>.<secret>` in the path: the
 * original file's bytes in, a pending audio id out (lib/diary/agent.ts
 * agentUpload).
 */
export async function POST(req: NextRequest, { params }: Context): Promise<NextResponse> {
  return agentUpload(req, (await params).token, 'audio');
}
