// Next 16 renamed the middleware.ts file convention to proxy.ts; this is that file.
import { NextRequest, NextResponse } from 'next/server';
import { SESSION_COOKIE, verifySession } from '@/lib/auth/session';
import { authEnv, isProduction } from '@/lib/env';

// The gate decides on the session cookie alone: an HMAC check, no network. A
// request without a valid passkey session carries no credential the gate
// accepts, so there is nothing to meter — the enroll token is checked by the
// /api/auth routes, never here.

const LOGIN_PATH = '/auth/keystatic';

// Next's dev-only react-refresh runtime evaluates code with eval(), so without
// this nothing hydrates under `npm run dev` — every client component is inert.
// Never emitted in production builds.
const IS_PROD = isProduction();

const DEV_EVAL = IS_PROD ? '' : " 'unsafe-eval'";

/**
 * CSP for /keystatic and /api/keystatic. Public routes get theirs statically
 * from next.config.mjs: that policy takes no per-request input, so emitting it
 * here would put an edge invocation on every page view to produce a constant
 * string. The two are deliberately different — this one trusts GitHub's API and
 * avatars because the CMS talks to them, and the public one must not.
 *
 * Nonce-based script-src works here because /keystatic is force-dynamic
 * (app/keystatic/layout.tsx), so every request gets a fresh nonce matching what
 * was just rendered. Public routes are statically prerendered, so a nonce baked
 * in at build time could never match a later request — which is why they stay
 * on 'unsafe-inline'.
 */
function buildCSP(nonce?: string): string {
  const scriptSrc = nonce ? `'self' 'nonce-${nonce}'` : "'self' 'unsafe-inline'";
  return [
    "default-src 'self'",
    `script-src ${scriptSrc}${DEV_EVAL}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' blob: data: https://avatars.githubusercontent.com",
    "font-src 'self' data:",
    "connect-src 'self' https://api.github.com https://raw.githubusercontent.com",
    "frame-ancestors 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "form-action 'self'",
  ].join('; ');
}

/** Random per-request nonce, base64-encoded per the CSP spec's nonce-value grammar. */
function makeNonce(): string {
  return Buffer.from(crypto.randomUUID()).toString('base64');
}

/**
 * Allows the request through to the actual Keystatic route render. The nonce
 * is forwarded on the *request* headers (not just the response) because
 * Next.js reads it from there to nonce its own internally-generated inline
 * scripts (RSC bootstrap, etc.) — see the Next.js CSP docs' proxy
 * pattern. Requires /keystatic to be force-dynamic: a statically prerendered
 * page would bake in a stale nonce that could never match a later request's.
 */
function allow(req: NextRequest): NextResponse {
  const nonce = makeNonce();
  const csp = buildCSP(nonce);
  const requestHeaders = new Headers(req.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('Content-Security-Policy', csp);
  const res = NextResponse.next({ request: { headers: requestHeaders } });
  res.headers.set('Content-Security-Policy', csp);
  return res;
}

function deny(status: number, body: string, extra?: HeadersInit): NextResponse {
  const res = new NextResponse(body, { status, headers: extra });
  // No page render happens on a deny path (redirect/error body only), so no
  // nonce is needed here — 'unsafe-inline' is harmless on a response with no
  // inline scripts of ours to begin with, and keeps this helper nonce-free.
  res.headers.set('Content-Security-Policy', buildCSP());
  res.headers.set('Cache-Control', 'no-store');
  return res;
}

/**
 * True for a top-level page load (as opposed to Keystatic's own fetch calls).
 * Only GET and HEAD: any other method comes from code, which needs a status it
 * can act on rather than an HTML login page.
 */
function isNavigation(req: NextRequest): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  if (req.headers.get('sec-fetch-mode') === 'navigate') return true;
  return (req.headers.get('accept') ?? '').includes('text/html');
}

export async function proxy(req: NextRequest): Promise<NextResponse> {
  const secret = authEnv().KEYSTATIC_SESSION_SECRET;

  // Fail closed: a gate that cannot verify a session denies everyone.
  if (!secret) return deny(503, 'Keystatic auth is not configured');

  if (await verifySession(req.cookies.get(SESSION_COOKIE)?.value, secret)) {
    return allow(req);
  }

  if (isNavigation(req)) {
    const { pathname, search } = req.nextUrl;
    const url = req.nextUrl.clone();
    url.pathname = LOGIN_PATH;
    url.search = `?next=${encodeURIComponent(pathname + search)}`;
    const res = NextResponse.redirect(url, 307);
    res.headers.set('Content-Security-Policy', buildCSP());
    res.headers.set('Cache-Control', 'no-store');
    return res;
  }

  return deny(401, JSON.stringify({ error: 'unauthorized' }), {
    'Content-Type': 'application/json',
  });
}

export const config = {
  // Only the gated paths. This used to match every route so it could set the
  // public CSP header, which put an invocation on every page view, image and
  // feed fetch to emit a constant string; that header is static in
  // next.config.mjs now. Matching by prefix rather than by file extension keeps
  // /keystatic/*.png gated too — excluding assets by extension would drop auth
  // on those requests.
  matcher: ['/keystatic', '/keystatic/:path*', '/api/keystatic', '/api/keystatic/:path*'],
};
