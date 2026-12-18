/**
 * The checks every /api/dashboard/writings route runs, in order: origin (403),
 * CMS session (401, or 503 when it cannot be checked), then for a body: JSON
 * content type (415), size (413), schema (400). Store failures map to 503
 * without the error itself reaching the response or the log.
 *
 * SERVER ONLY.
 */

import { NextResponse } from 'next/server';
import { checkContentType, checkOrigin, requireAdmin } from '@/lib/auth/guard';
import {
  parseInput,
  writingIdSchema,
  writingInputSchema,
  type WritingInput,
} from '@/lib/validation';
import { WritingSealError, WritingsNotConfiguredError } from '@/lib/writings/store';

/** Bytes a writings request body may carry: a full note, JSON-escaped, with room. */
export const WRITING_REQUEST_MAX = 200_000;

type Req = {
  headers: { get(name: string): string | null };
  cookies: { get(name: string): { value: string } | undefined };
  body: ReadableStream<Uint8Array> | null;
};

export type Checked<T> = { ok: true; data: T } | { ok: false; response: NextResponse };

const NO_STORE = { 'Cache-Control': 'no-store' };

export function writingsJson(body: unknown, status: number): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

/** Origin, then a current session. The enroll token opens nothing here. */
export async function checkWritingsCaller(req: Req): Promise<NextResponse | null> {
  if (!checkOrigin(req)) return writingsJson({ error: 'bad origin' }, 403);
  const auth = await requireAdmin(req);
  if (!auth.ok) {
    const status = auth.status === 503 ? 503 : 401;
    return writingsJson({ error: status === 503 ? auth.error : 'unauthorized' }, status);
  }
  if (auth.via !== 'session') return writingsJson({ error: 'unauthorized' }, 401);
  return null;
}

/** The body as text, or null past `max` bytes; the rest is never read. */
async function readCappedText(
  body: ReadableStream<Uint8Array> | null,
  max: number
): Promise<string | null> {
  if (!body) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > max) return null;
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** A note from the request body, refused by type, size and schema. */
export async function readWritingInput(req: Req): Promise<Checked<WritingInput>> {
  if (!checkContentType(req)) {
    return {
      ok: false,
      response: writingsJson({ error: 'unsupported media type' }, 415),
    };
  }
  const declared = req.headers.get('content-length');
  if (declared !== null && !(Number(declared) <= WRITING_REQUEST_MAX)) {
    return { ok: false, response: writingsJson({ error: 'too large' }, 413) };
  }
  const text = await readCappedText(req.body, WRITING_REQUEST_MAX);
  if (text === null)
    return { ok: false, response: writingsJson({ error: 'too large' }, 413) };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, response: writingsJson({ error: 'invalid_request' }, 400) };
  }
  return parseInput(raw, writingInputSchema, { headers: NO_STORE });
}

/** A note id from the path; anything but a UUID is no such note. */
export function parseWritingId(raw: string): Checked<string> {
  return parseInput(raw, writingIdSchema, {
    status: 404,
    error: 'not found',
    includeIssues: false,
    headers: NO_STORE,
  });
}

/** Store failures: missing config, a note that does not open, Redis down. */
export function writingsFailure(err: unknown): NextResponse {
  if (err instanceof WritingsNotConfiguredError) {
    return writingsJson({ error: 'not configured' }, 503);
  }
  if (err instanceof WritingSealError) {
    console.error(`[writings] note ${err.id} does not open`);
    return writingsJson({ error: 'note does not open' }, 500);
  }
  const kind = err instanceof Error ? err.name : 'unknown';
  console.error(`[writings] store unavailable (${kind})`);
  return writingsJson({ error: 'unavailable' }, 503);
}
