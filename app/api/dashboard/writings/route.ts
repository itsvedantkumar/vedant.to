import { NextRequest, NextResponse } from 'next/server';
import { createWriting } from '@/lib/writings/store';
import {
  checkWritingsCaller,
  readWritingInput,
  writingsFailure,
  writingsJson,
} from '@/lib/writings/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Saves a new note: 201 `{ id }`, or 409 `{ error: 'full' }` at the cap. */
export async function POST(req: NextRequest): Promise<NextResponse> {
  const refused = await checkWritingsCaller(req);
  if (refused) return refused;
  const input = await readWritingInput(req);
  if (!input.ok) return input.response;

  try {
    const out = await createWriting(input.data);
    if (out === 'full') return writingsJson({ error: 'full' }, 409);
    return writingsJson({ id: out.id }, 201);
  } catch (err) {
    return writingsFailure(err);
  }
}
