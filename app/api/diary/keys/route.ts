import { NextRequest, NextResponse } from 'next/server';
import { listDiaryCredentials } from '@/lib/diary/credentials';
import { credentialHash } from '@/lib/diary/crypto.mjs';
import { diaryJson, diaryUnavailable, requireDiaryAccess } from '@/lib/diary/guard';
import { linkKey } from '@/lib/diary/store';
import { diaryKeyBodySchema, parseJson } from '@/lib/validation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Links another passkey: the browser, holding the data key from an earlier
 * unlock, wraps it under the PRF output of the passkey that minted this
 * session (the one it just added). Stored under the session's credential
 * only, never over an existing wrap, and only while that passkey is still
 * the diary's: a session outliving its passkey's removal links nothing, so
 * every wrap belongs to a passkey in the list.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  const auth = await requireDiaryAccess(req, { body: 4096 });
  if (!auth.ok) return auth.response;

  const parsed = await parseJson(req, diaryKeyBodySchema, {
    invalid: { includeIssues: false },
  });
  if (!parsed.ok) return parsed.response;

  try {
    const cids = await Promise.all(
      (await listDiaryCredentials()).map((c) => credentialHash(c.id))
    );
    if (!cids.includes(auth.session.cid)) {
      return diaryJson({ error: 'no such passkey' }, 409, auth.refresh);
    }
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
