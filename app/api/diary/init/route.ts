import { NextRequest, NextResponse } from 'next/server';
import { diaryJson, diaryUnavailable, requireDiaryAccess } from '@/lib/diary/guard';
import { initDiary } from '@/lib/diary/store';
import { diaryInitBodySchema, parseJson } from '@/lib/validation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Creates the diary on its first unlock: the data key, wrapped for the
 * unlocking passkey and to the recovery public key, and the SHA-256 of its
 * manage proof, all made in the browser. The wrap is stored under the
 * session's own credential, never one the body names. Only the first init
 * ever succeeds.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  const auth = await requireDiaryAccess(req, { body: 4096 });
  if (!auth.ok) return auth.response;

  const parsed = await parseJson(req, diaryInitBodySchema, {
    invalid: { includeIssues: false },
  });
  if (!parsed.ok) return parsed.response;

  try {
    const result = await initDiary(
      auth.session.cid,
      parsed.data.wrap,
      parsed.data.recovery,
      parsed.data.manage
    );
    if (result === 'created') return diaryJson({ ok: true }, 201, auth.refresh);
    // The passkey was replaced after its session was checked: this unlock is over.
    if (result === 'gone') return diaryJson({ error: 'locked' }, 401, auth.refresh);
    return diaryJson({ error: 'already set up' }, 409, auth.refresh);
  } catch (err) {
    return diaryUnavailable(err);
  }
}
