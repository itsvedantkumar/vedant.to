import { NextRequest, NextResponse } from 'next/server';
import { diaryJson, diaryUnavailable, requireDiaryAccess } from '@/lib/diary/guard';
import { linkKey } from '@/lib/diary/store';
import { diaryKeyBodySchema, parseJson } from '@/lib/validation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Links another passkey: the browser, holding the data key from an earlier
 * unlock, wraps it under the PRF output of the passkey that minted this
 * session. Stored under the session's credential only, and never over an
 * existing wrap.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  const auth = await requireDiaryAccess(req, { body: 4096 });
  if (!auth.ok) return auth.response;

  const parsed = await parseJson(req, diaryKeyBodySchema, {
    invalid: { includeIssues: false },
  });
  if (!parsed.ok) return parsed.response;

  try {
    const result = await linkKey(auth.session.cid, parsed.data.wrap);
    if (result === 'linked') return diaryJson({ ok: true }, 201, auth.refresh);
    return diaryJson(
      { error: result === 'exists' ? 'already linked' : 'not set up' },
      409,
      auth.refresh
    );
  } catch (err) {
    return diaryUnavailable(err);
  }
}
