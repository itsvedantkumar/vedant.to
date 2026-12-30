import { after, NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getIP } from '@/lib/request';
import { redis } from '@/lib/redis';
import { limitStrict, makeRatelimit } from '@/lib/ratelimit';
import { isProduction, rawRedactKey } from '@/lib/env';
import { parseJson } from '@/lib/validation';
import { SITE_ORIGIN_RE } from '@/lib/constants';
import { parseWrappedKey, unwrapRedactKey } from '@/lib/redact';
import { LINE_PATTERN, openLine } from '@/lib/redact-line.mjs';
import { announceUnlock } from '@/lib/redact-notify';
import { notifySecurityEvent, requestContext } from '@/lib/auth/notify';

// scrypt (128 MiB per guess) needs the Node runtime.
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Every attempt spends a slot, right or wrong, and it is spent BEFORE the
// key derivation: `.limit()` is one atomic Redis call, whereas a
// getRemaining() peek followed by a spend-on-miss lets N concurrent requests
// all read the same count and all run scrypt (proxy.ts documents the same
// trap). 5 per IP per hour is plenty for a friend with a typo.
const ipRatelimit = makeRatelimit('redact', 5, '1 h');
// Backstop for IP rotation: 60 attempts per hour across the whole site. Real
// traffic here is a handful of humans, so this only trips under a distributed
// brute force — and then it closes the gate for everyone until the window
// passes, which is the intended failure mode.
const globalRatelimit = makeRatelimit('redact-global', 60, '1 h');

const bodySchema = z.object({
  /** Sealed lines, the one the reader clicked first. */
  lines: z.array(z.string().regex(LINE_PATTERN)).min(1).max(200),
  password: z.string().min(1).max(256),
  /** Where the reader is, for the notice. */
  page: z.string().regex(/^\/[a-z0-9/-]{0,200}$/),
});

// The page's sealed lines travel with the password, up to 16 KB each.
const MAX_BODY_BYTES = 512 * 1024;
const NO_STORE = { 'Cache-Control': 'no-store' } as const;

function isLocalhost(origin: string): boolean {
  try {
    return new URL(origin).hostname === 'localhost';
  } catch {
    return false;
  }
}

function json(body: Record<string, unknown>, status: number): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

/**
 * Run the notice after the response, so the reader waits on scrypt and nothing
 * else. `after` throws when there is no request scope, which is exactly how the
 * route tests call POST, so fall back to running it inline there.
 */
function afterResponse(work: () => Promise<unknown>): void {
  try {
    after(work);
  } catch {
    void work();
  }
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const declaredLength = Number(req.headers.get('content-length') ?? '0');
  if (!Number.isFinite(declaredLength) || declaredLength > MAX_BODY_BYTES) {
    return json({ error: 'too large' }, 413);
  }

  // Same-origin only: the page is the sole legitimate caller.
  const origin = req.headers.get('origin') ?? '';
  const validOrigin =
    SITE_ORIGIN_RE.test(origin) || (!isProduction() && isLocalhost(origin));
  if (!validOrigin) return json({ error: 'forbidden' }, 403);

  // Fail closed: without Redis there is no limiter, and an unthrottled
  // password check is an online brute-force oracle. Dev degrades to open.
  if (!redis && isProduction()) return json({ error: 'unavailable' }, 503);

  // No key, nothing to guess: say so before spending the reader's attempts.
  const wrappedKey = parseWrappedKey(rawRedactKey());
  if (!wrappedKey) {
    console.error('[redact] REDACT_KEY is missing or malformed');
    return json({ error: 'unavailable' }, 503);
  }

  // The length header is only a claim, so the cap is checked on the body too.
  const readBody = async (): Promise<unknown> => {
    const raw = await req.text();
    if (raw.length > MAX_BODY_BYTES) throw new Error('too large');
    return JSON.parse(raw);
  };
  const parsed = await parseJson({ json: readBody }, bodySchema, {
    invalid: { status: 400, error: 'bad request', includeIssues: false },
  });
  if (!parsed.ok) return parsed.response;
  const { lines, password, page } = parsed.data;

  // Spend both budgets atomically BEFORE the scrypt call, so a blocked or
  // flooding client can neither guess nor burn 128 MiB per request. A limiter
  // that errored or timed out spent nothing, so production refuses then, for
  // the same reason as the missing-Redis check above.
  const ip = getIP(req);
  let allowed: boolean;
  try {
    allowed =
      (!ipRatelimit || (await limitStrict(ipRatelimit, ip))) &&
      (!globalRatelimit || (await limitStrict(globalRatelimit, 'all')));
  } catch (err) {
    if (isProduction()) {
      console.error('[redact] rate limiter unavailable:', err);
      return json({ error: 'unavailable' }, 503);
    }
    allowed = true;
  }
  if (!allowed) return json({ error: 'slow down' }, 429);

  // One scrypt per attempt, right or wrong, however many lines were sent.
  const privateJwk = await unwrapRedactKey(wrappedKey, password);
  if (!privateJwk) return json({ error: 'wrong' }, 401);

  // The password is known good, so open every line of the page: the reader
  // typed it once and the other strips stop asking. A line this key does not
  // open is left out, unless it is the one the reader clicked.
  const opened = await Promise.all(lines.map((line) => openLine(privateJwk, line)));
  if (opened[0] === null) {
    console.error(`[redact] a line on ${page} was not sealed to this key`);
    return json({ error: 'unreadable' }, 500);
  }
  const texts: Record<string, string> = {};
  opened.forEach((text, i) => {
    if (text !== null) texts[lines[i]] = text;
  });

  // Read the headers now: by the time the notice runs the request is gone.
  const context = requestContext(req);
  const count = Object.keys(texts).length;
  afterResponse(() =>
    announceUnlock(
      { store: redis, send: notifySecurityEvent },
      { page, ip, context, count }
    )
  );
  return json({ texts }, 200);
}
