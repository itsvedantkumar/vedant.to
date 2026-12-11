import { NextRequest, NextResponse } from 'next/server';
import { FRESH_UNLOCK_SEC, removeDiaryCredential } from '@/lib/diary/credentials';
import { credentialHash } from '@/lib/diary/crypto.mjs';
import { diaryJson, diaryUnavailable, requireDiaryAccess } from '@/lib/diary/guard';
import { diaryCredentialIdSchema, parseInput } from '@/lib/validation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

/**
 * Removes a diary passkey and its wrap of the data key, and ends every
 * session it opened. Needs the manage proof and a passkey unlock from the
 * last few minutes. Refused for the passkey that unlocked this session (it
 * is the one in your hand; unlock with another to remove it) and for the
 * last wrap a current passkey holds, which would leave only the recovery key
 * able to open the diary.
 */
export async function DELETE(
  req: NextRequest,
  { params }: Context
): Promise<NextResponse> {
  const auth = await requireDiaryAccess(req, { manage: true });
  if (!auth.ok) return auth.response;
  const id = parseInput((await params).id, diaryCredentialIdSchema, {
    includeIssues: false,
  });
  if (!id.ok) return id.response;
  if (Math.floor(Date.now() / 1000) - auth.session.auth > FRESH_UNLOCK_SEC) {
    return diaryJson({ error: 'unlock again' }, 401, auth.refresh);
  }

  try {
    if ((await credentialHash(id.data)) === auth.session.cid) {
      return diaryJson({ error: 'in use' }, 409, auth.refresh);
    }
    const result = await removeDiaryCredential(id.data);
    if (result === 'removed') return diaryJson({ ok: true }, 200, auth.refresh);
    if (result === 'last') return diaryJson({ error: 'last linked' }, 409, auth.refresh);
    return diaryJson({ error: 'no passkey' }, 404, auth.refresh);
  } catch (err) {
    return diaryUnavailable(err);
  }
}
