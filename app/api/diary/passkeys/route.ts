import { NextRequest, NextResponse } from 'next/server';
import { linkedHashes, listDiaryCredentials } from '@/lib/diary/credentials';
import { credentialHash } from '@/lib/diary/crypto.mjs';
import { diaryJson, diaryUnavailable, requireDiaryAccess } from '@/lib/diary/guard';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * The diary's passkeys, oldest first: names and times, whether each holds a
 * wrap of the data key (`linked`), whether a counter regression suspended it
 * (`suspended`: it opens nothing), and which one unlocked this session
 * (`current`). Never a public key or a wrap.
 */
export async function GET(req: NextRequest): Promise<NextResponse> {
  const auth = await requireDiaryAccess(req, { read: true });
  if (!auth.ok) return auth.response;
  try {
    const creds = await listDiaryCredentials();
    const cids = await Promise.all(creds.map((c) => credentialHash(c.id)));
    const linked = await linkedHashes(cids);
    const passkeys = creds.map((c, i) => ({
      id: c.id,
      label: c.label,
      createdAt: c.createdAt,
      lastUsedAt: c.lastUsedAt,
      linked: linked.has(cids[i]),
      suspended: c.suspended,
      current: cids[i] === auth.session.cid,
    }));
    return diaryJson({ passkeys }, 200, auth.refresh);
  } catch (err) {
    return diaryUnavailable(err);
  }
}
