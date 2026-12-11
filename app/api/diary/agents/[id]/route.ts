import { NextRequest, NextResponse } from 'next/server';
import { diaryJson, diaryUnavailable, requireDiaryAccess } from '@/lib/diary/guard';
import { removeAgent } from '@/lib/diary/store';
import { diaryIdSchema, parseInput } from '@/lib/validation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

/**
 * Turns a connection off: its wrap is deleted, so its link opens nothing.
 * Needs the manage proof, like every deletion.
 */
export async function DELETE(
  req: NextRequest,
  { params }: Context
): Promise<NextResponse> {
  const auth = await requireDiaryAccess(req, { manage: true });
  if (!auth.ok) return auth.response;
  const id = parseInput((await params).id, diaryIdSchema, { includeIssues: false });
  if (!id.ok) return id.response;

  try {
    return (await removeAgent(id.data))
      ? diaryJson({ ok: true }, 200, auth.refresh)
      : diaryJson({ error: 'no agent' }, 404, auth.refresh);
  } catch (err) {
    return diaryUnavailable(err);
  }
}
