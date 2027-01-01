// Next 16 renamed the middleware.ts file convention to proxy.ts; this is that file.
import { type NextFetchEvent, NextRequest, NextResponse } from 'next/server';
import { isAdminHost } from '@/lib/admin/host';
import {
  isTrackedPath,
  OWNER_COOKIE,
  ownerCookie,
  shouldInitAnalytics,
} from '@/lib/analytics';
import { consentCookie, consentState, needsUnaskedMark } from '@/lib/consent';
import { sessionStanding } from '@/lib/auth/guard';
import {
  SESSION_COOKIE,
  signOwnerMark,
  verifyOwnerMark,
  verifySession,
} from '@/lib/auth/session';
import { ADMIN_URL } from '@/lib/constants';
import { DIARY_REFERRER, DIARY_ROBOTS } from '@/lib/diary/headers.mjs';
import { isDiaryHost } from '@/lib/diary/host';
import { authEnv, isProduction, r2Env, runtimeEnv } from '@/lib/env';
import { captureServerPageview } from '@/lib/posthog/capture';
import { recordOwnerAddress } from '@/lib/visitors/owner';
import {
  adoptedId,
  DID_COOKIE,
  didCookie,
  didOf,
  isVisitorId,
  newVisitorId,
  RETURN_COOKIE,
  returnCookie,
  VISITOR_COOKIE,
  visitorCookie,
} from '@/lib/visitor-id';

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
 * CSP for the gated paths (GATED_PATH) and every admin-host response. Public
 * routes get theirs statically
 * from next.config.mjs: that policy takes no per-request input, so emitting it
 * here would put an edge invocation on every page view to produce a constant
 * string. The two are deliberately different — this one trusts GitHub's API and
 * avatars because the CMS talks to them, and the public one must not.
 *
 * Nonce-based script-src works here because /keystatic and /dashboard are
 * force-dynamic (their layout.tsx), so every request gets a fresh nonce matching what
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
 * CSP for the diary host (docs/diary.md). Stricter than the CMS's: connect-src
 * is the diary's own API plus, when R2's keys are set, R2's S3 API origin,
 * where sealed files are read and written through signed links
 * (/api/diary/files) and nothing is accepted without a signature. No other
 * origin appears, which keeps analytics out even if a script tried.
 * Audio and video play from blob: URLs of files decrypted in the page, so media
 * may come from blob: and nowhere else.
 * The page is force-dynamic (app/diary/layout.tsx), so a nonce is safe here.
 */
function buildDiaryCSP(nonce?: string): string {
  if (!nonce) {
    return "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
  }
  const storage = r2Env().credentials?.endpoint;
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}'${DEV_EVAL}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    'media-src blob:',
    "font-src 'self'",
    storage ? `connect-src 'self' ${new URL(storage).origin}` : "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "object-src 'none'",
  ].join('; ');
}

/** Paths on the diary host that go through untouched (besides the pages themselves). */
const DIARY_PASSTHROUGH = /^\/(?:api\/diary\/|_next\/|icon\.png$|apple-icon\.png$)/;

/** The diary's pages: the timeline and the record screen. Keys start with `/`, so no prototype name can match. */
const DIARY_PAGES: Record<string, true> = { '/': true, '/record': true };

/**
 * Everything the diary host serves. The pages live at the internal routes
 * /diary and /diary/record, which next.config.mjs maps `/` and `/record` to
 * on this host (a direct /diary or /diary/record is a 404 here); the diary
 * API passes through; every other path, the public site and the PostHog
 * proxy included, is a 404 here. Every response is off the record.
 */
function diaryProxy(req: NextRequest): NextResponse {
  const { pathname } = req.nextUrl;
  const isRead = req.method === 'GET' || req.method === 'HEAD';
  let res: NextResponse;
  let csp = buildDiaryCSP();

  if (DIARY_PAGES[pathname] && isRead) {
    const nonce = makeNonce();
    csp = buildDiaryCSP(nonce);
    const requestHeaders = new Headers(req.headers);
    requestHeaders.set('x-nonce', nonce);
    requestHeaders.set('Content-Security-Policy', csp);
    res = NextResponse.next({ request: { headers: requestHeaders } });
  } else if (DIARY_PAGES[pathname]) {
    res = new NextResponse('method not allowed', {
      status: 405,
      headers: { Allow: 'GET, HEAD' },
    });
  } else if (pathname === '/robots.txt' && isRead) {
    res = new NextResponse('User-agent: *\nDisallow: /\n', {
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  } else if (DIARY_PASSTHROUGH.test(pathname)) {
    res = NextResponse.next();
  } else {
    res = new NextResponse('not found', { status: 404 });
  }

  res.headers.set('Content-Security-Policy', csp);
  res.headers.set('Cache-Control', 'no-store');
  res.headers.set('X-Robots-Tag', DIARY_ROBOTS);
  res.headers.set('Referrer-Policy', DIARY_REFERRER);
  return res;
}

/** The paths behind the passkey session: the editor and the dashboard, pages and APIs. */
const GATED_PATH = /^\/(?:api\/)?(?:keystatic|dashboard)(?:\/|$)/i;

/** Paths on the admin host that go through ungated: the login and its API, and assets. */
const ADMIN_PASSTHROUGH =
  /^\/(?:auth\/keystatic(?:\/|$)|api\/auth\/|_next\/|images\/|icon\.png$|apple-icon\.png$|favicon\.ico$)/;

/** What the admin host's own robots header and robots.txt say: nothing here is for crawlers. */
const ADMIN_ROBOTS = 'noindex, nofollow';

/** Pages that live on the admin host in production; the site host sends them there. */
const MOVED_PAGE = /^\/(?:keystatic|auth\/keystatic|dashboard)(?:\/|$)/i;

/** Their APIs: on the site host in production they do not exist. */
const MOVED_API = /^\/api\/(?:keystatic|auth|dashboard)(?:\/|$)/i;

/** PostHog's proxy (next.config.mjs rewrites, app/mx). */
const POSTHOG_PATH = /^\/mx\//i;

/**
 * The admin host (docs/admin.md), production only. `/` is the dashboard home,
 * which next.config.mjs rewrites `/` to on this host; the editor and the
 * dashboard are gated; the login, its API and assets pass through; every
 * other path, the public site and the PostHog proxy included, is a 404 here.
 * Every response is off the record and carries this proxy's CSP, never the
 * public one.
 */
async function adminProxy(req: NextRequest, paths: RoutePaths): Promise<NextResponse> {
  const gated = matching(GATED_PATH, paths);
  let res: NextResponse;
  if (req.nextUrl.pathname === '/') {
    res = await gate(req, '/dashboard');
  } else if (gated) {
    res = canonical(req) ?? (await gate(req, gated));
  } else if (
    req.nextUrl.pathname === '/robots.txt' &&
    (req.method === 'GET' || req.method === 'HEAD')
  ) {
    res = new NextResponse('User-agent: *\nDisallow: /\n', {
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  } else if (paths.every((path) => ADMIN_PASSTHROUGH.test(path))) {
    res = NextResponse.next();
  } else {
    res = new NextResponse('not found', { status: 404 });
  }
  const page = req.nextUrl.pathname === '/' || gated !== undefined;
  if (page && res.headers.get('x-middleware-next') === '1' && isNavigation(req)) {
    await markOwner(req, res);
  }
  if (!res.headers.has('Content-Security-Policy')) {
    res.headers.set('Content-Security-Policy', buildCSP());
  }
  res.headers.set('Cache-Control', 'no-store');
  res.headers.set('X-Robots-Tag', ADMIN_ROBOTS);
  return res;
}

/**
 * Gives a browser signed in to admin the owner mark when it has none, so its
 * visits are labelled `you` (lib/visitors/stamp.ts). The passkey sign-in sets
 * the mark too; this covers a browser signed in before marks existed or one
 * whose mark was lost. Only a current session earns one: a session revoked by
 * a later sign-out, or one whose standing cannot be read, does not. The
 * address is noted as the owner's, as at sign-in (lib/visitors/owner.ts).
 */
async function markOwner(req: NextRequest, res: NextResponse): Promise<void> {
  const secret = authEnv().KEYSTATIC_SESSION_SECRET;
  if (!secret || (await verifyOwnerMark(req.cookies.get(OWNER_COOKIE)?.value, secret))) {
    return;
  }
  const session = await verifySession(req.cookies.get(SESSION_COOKIE)?.value, secret);
  if (!session || (await sessionStanding(session)) !== 'current') return;
  res.headers.append('Set-Cookie', ownerCookie(await signOwnerMark(secret)));
  await recordOwnerAddress(req);
}

/**
 * The site host (any host but the diary's and the admin's) in production: the
 * editor, its login and the dashboard moved to the admin host. Pages get a
 * 308 to the same path there; APIs are 404 so nothing on the public origin
 * can still mint or use a session. Null for every other path. Never cached,
 * so a rollback of the move cannot strand a browser in a redirect loop.
 */
function moved(req: NextRequest, paths: RoutePaths): NextResponse | null {
  if (matching(MOVED_PAGE, paths)) {
    // The path as asked, canonically spelled: `%2F` stays (Keystatic's own
    // branch names carry it), and the admin host gates the same spelling.
    const to = canonicalPath(req.nextUrl.pathname);
    const res = NextResponse.redirect(`${ADMIN_URL}${to}${req.nextUrl.search}`, 308);
    res.headers.set('Cache-Control', 'no-store');
    return res;
  }
  if (matching(MOVED_API, paths)) {
    return deny(404, JSON.stringify({ error: 'not found' }), {
      'Content-Type': 'application/json',
    });
  }
  return null;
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

/**
 * A request next.config.mjs forwards to PostHog, without its cookies: a
 * rewrite passes on every header it gets, and the HttpOnly ones among this
 * site's cookies are for this server alone. The page script puts all PostHog
 * needs in the URL and the body.
 */
function withoutCookies(req: NextRequest): NextResponse {
  const headers = new Headers(req.headers);
  headers.delete('cookie');
  return NextResponse.next({ request: { headers } });
}

/** The ways the router may read one request path; see routePaths(). */
type RoutePaths = readonly [resolved: string, decoded: string];

/**
 * The paths the app router may serve: `req.nextUrl.pathname` stays
 * percent-encoded while routing decodes it, so `/%64ashboard` reaches the
 * dashboard; an encoded `%2F` may or may not act as a separator, so
 * `/keystatic/a%2F..%2F..%2Fblog` may be the editor or `/blog`. Both readings
 * are returned, dot segments resolved and not: a rule that gates or moves
 * applies when either reading matches, so no spelling slips past it. Null when
 * the encoding is malformed.
 */
function routePaths(req: NextRequest): RoutePaths | null {
  try {
    const decoded = decodeURIComponent(req.nextUrl.pathname);
    return [new URL(`http://h${decoded}`).pathname, decoded];
  } catch {
    return null;
  }
}

/** The first reading `rule` matches, to gate or move by. */
function matching(rule: RegExp, paths: RoutePaths): string | undefined {
  return paths.find((path) => rule.test(path));
}

export async function proxy(
  req: NextRequest,
  event: NextFetchEvent
): Promise<NextResponse> {
  const host = req.headers.get('host');
  if (isDiaryHost(host)) return diaryProxy(req);
  const paths = routePaths(req);
  if (paths === null) return deny(400, 'bad request path');
  if (isAdminHost(host)) return adminProxy(req, paths);
  if (runtimeEnv().VERCEL_ENV === 'production') {
    const res = moved(req, paths);
    if (res) return res;
  }
  // The host matchers below name a host pattern, not the exact host, so a
  // look-alike host can land here on any path; the gate is for GATED_PATH only.
  const gated = matching(GATED_PATH, paths);
  if (gated) return canonical(req) ?? gate(req, gated);
  if (matching(POSTHOG_PATH, paths)) return withoutCookies(req);
  if (isPageLoad(req, paths)) return visit(req, event);
  return NextResponse.next();
}

/**
 * A reader's browser loading a public page: a GET navigation that is no
 * prefetch or prerender, on a path analytics may see in every reading.
 */
function isPageLoad(req: NextRequest, paths: RoutePaths): boolean {
  return (
    req.method === 'GET' &&
    isNavigation(req) &&
    !(req.headers.get('sec-purpose') ?? '').includes('prefetch') &&
    paths.every(isTrackedPath)
  );
}

/** The request's hostname, port dropped, from the Host header the host checks above read. */
function hostnameOf(req: NextRequest): string {
  const host = req.headers.get('host');
  if (!host) return req.nextUrl.hostname;
  try {
    return new URL(`http://${host}`).hostname;
  } catch {
    return req.nextUrl.hostname;
  }
}

/**
 * The visitor id (lib/visitor-id.ts) on a public page load: the reader's own
 * when valid, else the one posthog-js already stored, else a new one; renewed
 * for 400 days on every load. Under the same rule the page script starts by
 * (shouldInitAnalytics: production, never a preview), the server's own page
 * view goes to PostHog after the response, so a reader whose browser blocks
 * the script is still counted. A reader the consent switch (lib/consent.ts)
 * must ask first, or who said no, gets neither: only the `consent=ask` cookie
 * the page script shows the banner by, until they answer. One it need not ask
 * gets `consent=unasked`, which lets the page script start.
 *
 * What the reader did goes with the page view: a return visit (a valid id
 * came in) counts as staying, and the `vd` level the page script last
 * reported (app/api/seen/route.ts) is kept and raised to it. A return visit
 * also sets `vr` once, so the page script's reports, which `vd` alone would
 * not tell, count it too. The owner mark goes unverified; the page view's
 * labels check it (lib/visitors/stamp.ts).
 */
function visit(req: NextRequest, event: NextFetchEvent): NextResponse {
  const hostname = hostnameOf(req);
  const mode = process.env.NEXT_PUBLIC_ANALYTICS_CONSENT;
  const cookieHeader = req.headers.get('cookie') ?? '';
  const consent = consentState({
    mode,
    country: req.headers.get('x-vercel-ip-country'),
    cookieHeader,
  });
  if (consent !== 'collect') {
    const res = NextResponse.next();
    if (consent === 'ask')
      res.headers.append('Set-Cookie', consentCookie('ask', hostname));
    return res;
  }
  const own = req.cookies.get(VISITOR_COOKIE)?.value;
  const firstLoad = !isVisitorId(own);
  const id = firstLoad ? (adoptedId(cookieHeader) ?? newVisitorId()) : own;
  const reported = didOf(req.cookies.get(DID_COOKIE)?.value);
  const did = reported === 'c' ? 'c' : !firstLoad || reported === 's' ? 's' : '';
  const res = NextResponse.next();
  res.headers.append('Set-Cookie', visitorCookie(id, hostname));
  if (needsUnaskedMark({ mode, cookieHeader })) {
    res.headers.append('Set-Cookie', consentCookie('unasked', hostname));
  }
  // Raised only where the script has reported; `did` is never below it.
  if (reported !== null && did !== reported) {
    res.headers.append('Set-Cookie', didCookie(did || '0', hostname));
  }
  if (!firstLoad && req.cookies.get(RETURN_COOKIE)?.value !== '1') {
    res.headers.append('Set-Cookie', returnCookie(hostname));
  }
  const env = runtimeEnv();
  if (
    shouldInitAnalytics({
      key: process.env.NEXT_PUBLIC_POSTHOG_KEY,
      deployEnv: env.VERCEL_ENV ?? env.NODE_ENV,
      hostname,
    })
  ) {
    event.waitUntil(
      captureServerPageview({
        id,
        firstLoad,
        url: req.nextUrl.href,
        headers: req.headers,
        ownerMark: req.cookies.get(OWNER_COOKIE)?.value,
        did,
        scripted: reported !== null,
      })
    );
  }
  return res;
}

/**
 * A gated path asked for in another spelling (`/%64ashboard`, `/a/../dashboard`):
 * a 308 to the canonical one, which meets the gate there, so the router, which
 * answers 500 to such a path on a dynamic route, only sees canonical ones. Only
 * escapes of unreserved characters are decoded: `%2F` or `%2C` are structure
 * Keystatic puts in its own URLs (a branch `feat%2Fx`) and stay as they are.
 * Null when the path is already canonical.
 */
function canonical(req: NextRequest): NextResponse | null {
  const { pathname } = req.nextUrl;
  const target = canonicalPath(pathname);
  if (target === pathname) return null;
  const url = req.nextUrl.clone();
  url.pathname = target;
  const res = NextResponse.redirect(url, 308);
  res.headers.set('Cache-Control', 'no-store');
  return res;
}

/**
 * `pathname` with only unreserved escapes decoded, dot segments resolved and
 * one leading slash: Next cuts the origin off a same-host Location, and a path
 * that starts with two slashes would then name another host.
 */
function canonicalPath(pathname: string): string {
  const spelled = pathname.replace(/%[0-9A-Fa-f]{2}/g, (escape) => {
    const char = String.fromCharCode(parseInt(escape.slice(1), 16));
    return /[A-Za-z0-9._~-]/.test(char) ? char : escape;
  });
  return new URL(`http://h${spelled}`).pathname.replace(/^\/{2,}/, '/');
}

/**
 * The passkey gate: a valid session passes with a nonce CSP; a page load
 * without one goes to the login page, which returns to `nextPath` (plus this
 * request's query); any other request gets a status it can act on.
 */
async function gate(req: NextRequest, nextPath: string): Promise<NextResponse> {
  const secret = authEnv().KEYSTATIC_SESSION_SECRET;

  // Fail closed: a gate that cannot verify a session denies everyone.
  if (!secret) return deny(503, 'Keystatic auth is not configured');

  if (await verifySession(req.cookies.get(SESSION_COOKIE)?.value, secret)) {
    return allow(req);
  }

  if (isNavigation(req)) {
    const url = req.nextUrl.clone();
    url.pathname = LOGIN_PATH;
    url.search = `?next=${encodeURIComponent(nextPath + req.nextUrl.search)}`;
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
  // The gated paths, the hosts and paths production moves, and the public
  // pages, for the visitor id. The public CSP header is static in
  // next.config.mjs, not set here. The gated paths match by prefix rather than
  // by file extension so /keystatic/*.png stays gated too — excluding assets
  // by extension would drop auth on those requests.
  matcher: [
    '/keystatic',
    '/keystatic/:path*',
    '/api/keystatic',
    '/api/keystatic/:path*',
    '/dashboard',
    '/dashboard/:path*',
    '/api/dashboard/:path*',
    // Not gated: matched so production can move them to the admin host.
    '/auth/keystatic',
    '/auth/keystatic/:path*',
    '/api/auth/:path*',
    // PostHog's proxy: matched so no cookie is forwarded (withoutCookies()).
    '/mx/:path*',
    // Any percent-encoded path: routing decodes it, so `/%64ashboard` is the
    // dashboard; routePaths() decodes it here too and the rules above apply.
    '/((?!_next/static|_next/image).*%.*)',
    // The diary host (site.config.mjs diaryUrl), every path but build output.
    // A literal because Next reads matchers statically; isDiaryHost() decides
    // exactly, and anything else that matched passes untouched (GATED_PATH).
    {
      source: '/((?!_next/static|_next/image).*)',
      has: [{ type: 'host', value: 'diary\\..+' }],
    },
    // The admin host (site.config.mjs adminUrl), the same way: isAdminHost()
    // decides exactly.
    {
      source: '/((?!_next/static|_next/image).*)',
      has: [{ type: 'host', value: 'admin\\..+' }],
    },
    // Public pages, for the visitor id (visit()): not build output, APIs,
    // PostHog's /mx (above), the social-card images under /og (fetched by link
    // previews, not read), images or /.well-known, nor any path with a dot,
    // which is a file (no page route has one), nor a router or browser prefetch.
    {
      source: '/((?!_next/|api/|mx/|og(?:/|$)|images/|\\.well-known/|.*\\..*).*)',
      missing: [
        { type: 'header', key: 'next-router-prefetch' },
        { type: 'header', key: 'purpose', value: 'prefetch' },
      ],
    },
  ],
};
