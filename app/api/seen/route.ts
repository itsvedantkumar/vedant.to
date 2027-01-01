import { after, NextRequest, NextResponse } from 'next/server';
import { OWNER_COOKIE, shouldInitAnalytics } from '@/lib/analytics';
import { checkContentType } from '@/lib/auth/guard';
import { consentState } from '@/lib/consent';
import { runtimeEnv } from '@/lib/env';
import { captureVisitorReport, underCap } from '@/lib/posthog/capture';
import { readCapped } from '@/lib/request';
import { seenReportSchema } from '@/lib/validation';
import {
  adoptedId,
  DID_COOKIE,
  didCookie,
  didOf,
  isVisitorId,
  RETURN_COOKIE,
  VISITOR_COOKIE,
} from '@/lib/visitor-id';
import { didMax, NOT_A_READER } from '@/lib/visitors/kind.mjs';
import { LABEL_WAIT_MS, readerIp, stampOf } from '@/lib/visitors/stamp';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** A report is a level and four addresses at most; 512 bytes is generous. */
const MAX_BODY_BYTES = 512;

/** The answer to a report that is not heard: nothing written, nothing said why. */
function quiet(): NextResponse {
  return new NextResponse(null, {
    status: 204,
    headers: { 'Cache-Control': 'no-store' },
  });
}

/**
 * True for a request the site's own page sent. `Sec-Fetch-Site` is set by the
 * browser and cannot be forged from a page; a browser too old to send it must
 * name this origin. Not checkOrigin (lib/auth/guard.ts): in production that
 * accepts only the admin origin.
 */
function fromThisSite(req: NextRequest): boolean {
  const site = req.headers.get('sec-fetch-site');
  if (site !== null) return site === 'same-origin';
  return req.headers.get('origin') === req.nextUrl.origin;
}

/** The body as a report, or null when it is too long, not JSON or not one. */
async function reportOf(req: NextRequest) {
  try {
    const text = await readCapped(req, MAX_BODY_BYTES);
    if (text === null) return null;
    const parsed = seenReportSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * `POST /api/seen`: the page script's report of what its reader did (a
 * click, or staying, a second page) and the WebRTC addresses it found
 * (lib/visitor-report.ts). Labels the reader at once (lib/visitors/stamp.ts)
 * and sends a `visitor_report` with the labels; the `vd` cookie keeps the
 * highest level heard, so the next page view knows it. Only for the reader
 * the proxy counts, on the site, under the same hourly cap as page views; the
 * visitor is the one its `vid` cookie names (else, as the proxy does, the id
 * posthog-js stored: a reader who agreed under the consent switch has no `vid`
 * until their next load), never one the body could name. A browser the proxy
 * saw come back (`vr`) has stayed, whatever level the report carries.
 *
 * The answer comes after the write, because the page script sends its next
 * report then. Once a claimed address is looked up, it comes a fixed time
 * later instead, the longest the labels may take: the sender learns nothing
 * of an address it only names, and its reports still go in order.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  if (!fromThisSite(req) || !checkContentType(req)) return quiet();
  const hostname = req.nextUrl.hostname;
  const env = runtimeEnv();
  if (
    !shouldInitAnalytics({
      key: process.env.NEXT_PUBLIC_POSTHOG_KEY,
      deployEnv: env.VERCEL_ENV ?? env.NODE_ENV,
      hostname,
    }) ||
    consentState({
      mode: process.env.NEXT_PUBLIC_ANALYTICS_CONSENT,
      country: req.headers.get('x-vercel-ip-country'),
      cookieHeader: req.headers.get('cookie') ?? '',
    }) !== 'collect'
  ) {
    return quiet();
  }
  const own = req.cookies.get(VISITOR_COOKIE)?.value;
  const id = isVisitorId(own) ? own : adoptedId(req.headers.get('cookie') ?? '');
  const ua = req.headers.get('user-agent') ?? '';
  if (id === null || !ua || NOT_A_READER.test(ua)) return quiet();

  const body = await reportOf(req);
  if (!body) {
    return NextResponse.json(
      { error: 'bad report' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } }
    );
  }
  if (!(await underCap(readerIp(req.headers) ?? 'unknown'))) return quiet();

  const returned = req.cookies.get(RETURN_COOKIE)?.value === '1' ? 's' : '';
  const did = didMax(
    didMax(didOf(req.cookies.get(DID_COOKIE)?.value) ?? '', returned),
    body.did ?? ''
  );
  const ips = body.ips ?? [];
  const claims = Promise.withResolvers<true>();
  const write = async () => {
    const stamp = await stampOf({
      headers: req.headers,
      ownerMark: req.cookies.get(OWNER_COOKIE)?.value,
      did,
      realIps: ips,
      onClaims: () => claims.resolve(true),
    });
    await captureVisitorReport({
      id,
      host: req.nextUrl.host,
      headers: req.headers,
      did,
      ips,
      stamp,
    });
  };
  const written = write();
  if (await Promise.race([claims.promise, written])) {
    after(written);
    const hold = Promise.withResolvers<void>();
    setTimeout(hold.resolve, LABEL_WAIT_MS);
    await hold.promise;
  }
  const res = quiet();
  res.headers.append('Set-Cookie', didCookie(did || '0', hostname));
  return res;
}
