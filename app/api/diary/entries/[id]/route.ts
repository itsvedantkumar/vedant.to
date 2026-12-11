import { NextRequest, NextResponse } from 'next/server';
import { diaryJson, diaryUnavailable, requireDiaryAccess } from '@/lib/diary/guard';
import { deleteEntry } from '@/lib/diary/store';
import { diaryIdSchema, parseInput } from '@/lib/validation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

/**
 * Deletes one entry, from the entries and the timeline together, and moves
 * its photos to the trash in the same store script (they 404 at once; the
 * nightly backup purges their bytes after 30 days). Needs the manage proof:
 * a stolen session cookie can read ciphertext, never delete.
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
    return (await deleteEntry(id.data))
      ? diaryJson({ ok: true }, 200, auth.refresh)
      : diaryJson({ error: 'no entry' }, 404, auth.refresh);
  } catch (err) {
    return diaryUnavailable(err);
  }
}
