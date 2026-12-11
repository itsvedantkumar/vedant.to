import { NextRequest, NextResponse } from 'next/server';
import { agentExpiresAt } from '@/lib/diary/agent';
import { diaryJson, diaryUnavailable, requireDiaryAccess } from '@/lib/diary/guard';
import { agentActivity, getAgent, keepAgent, removeAgent } from '@/lib/diary/store';
import {
  DIARY_BODY_MAX,
  diaryAgentActionBodySchema,
  diaryIdSchema,
  parseInput,
  parseJson,
} from '@/lib/validation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

/**
 * Keeps a connection (`{"action":"keep"}`): its link's idle days start again
 * from now. Needs the manage proof, like every change to who can open the
 * diary. A link already past its idle days is removed, not revived: 404.
 */
export async function POST(req: NextRequest, { params }: Context): Promise<NextResponse> {
  const auth = await requireDiaryAccess(req, { body: DIARY_BODY_MAX, manage: true });
  if (!auth.ok) return auth.response;
  const id = parseInput((await params).id, diaryIdSchema, { includeIssues: false });
  if (!id.ok) return id.response;
  const parsed = await parseJson(req, diaryAgentActionBodySchema, {
    invalid: { includeIssues: false },
  });
  if (!parsed.ok) return parsed.response;

  try {
    const record = await getAgent(id.data);
    if (record) {
      const now = Date.now();
      const activity = await agentActivity(id.data);
      if (now > agentExpiresAt({ at: record.at, ...activity })) {
        await removeAgent(id.data);
      } else if (await keepAgent(id.data, now)) {
        const expiresAt = agentExpiresAt({
          at: record.at,
          used: activity.used,
          kept: now,
        });
        return diaryJson({ ok: true, expiresAt }, 200, auth.refresh);
      }
    }
    return diaryJson({ error: 'no agent' }, 404, auth.refresh);
  } catch (err) {
    return diaryUnavailable(err);
  }
}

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
