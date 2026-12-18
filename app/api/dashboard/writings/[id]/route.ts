import { NextRequest, NextResponse } from 'next/server';
import { deleteWriting, updateWriting } from '@/lib/writings/store';
import {
  checkWritingsCaller,
  parseWritingId,
  readWritingInput,
  writingsFailure,
  writingsJson,
} from '@/lib/writings/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

/** Replaces a note's title and body: 200, or 404 when there is no such note. */
export async function PUT(req: NextRequest, { params }: Context): Promise<NextResponse> {
  const refused = await checkWritingsCaller(req);
  if (refused) return refused;
  const id = parseWritingId((await params).id);
  if (!id.ok) return id.response;
  const input = await readWritingInput(req);
  if (!input.ok) return input.response;

  try {
    return (await updateWriting(id.data, input.data))
      ? writingsJson({ ok: true }, 200)
      : writingsJson({ error: 'not found' }, 404);
  } catch (err) {
    return writingsFailure(err);
  }
}

/** Deletes a note: 204, or 404 when there is no such note. */
export async function DELETE(
  req: NextRequest,
  { params }: Context
): Promise<NextResponse> {
  const refused = await checkWritingsCaller(req);
  if (refused) return refused;
  const id = parseWritingId((await params).id);
  if (!id.ok) return id.response;

  try {
    if (!(await deleteWriting(id.data))) return writingsJson({ error: 'not found' }, 404);
    return new NextResponse(null, {
      status: 204,
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (err) {
    return writingsFailure(err);
  }
}
