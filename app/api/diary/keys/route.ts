import { NextRequest, NextResponse } from 'next/server';
import { diaryJson, diaryUnavailable, requireDiaryAccess } from '@/lib/diary/guard';
import { linkKey } from '@/lib/diary/store';
import { diaryKeyBodySchema, parseJson } from '@/lib/validation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Links another passkey: the browser, holding the data key from an earlier
 * unlock (and so its manage proof), wraps it under the PRF output of the
 * passkey that minted this session (the one it just added). Stored under the
 * session's credential only, never over an existing wrap, and only while that
 * passkey is still current: the store checks that in the same script, so a
 * removal racing this request links nothing.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  const auth = await requireDiaryAccess(req, { body: 4096, manage: true });
  if (!auth.ok) return auth.response;

  const parsed = await parseJson(req, diaryKeyBodySchema, {
    invalid: { includeIssues: false },
  });
  if (!parsed.ok) return parsed.response;

  try {
    const result = await linkKey(auth.session.cid, parsed.data.wrap);
    if (result === 'linked') return diaryJson({ ok: true }, 201, auth.refresh);
    const error =
      result === 'exists'
        ? 'already linked'
        : result === 'gone'
          ? 'no such passkey'
          : 'not set up';
    return diaryJson({ error }, 409, auth.refresh);
  } catch (err) {
    return diaryUnavailable(err);
  }
}
