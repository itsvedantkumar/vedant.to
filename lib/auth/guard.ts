/**
 * Shared authorisation + CSRF helpers for the /api/auth/* route handlers.
 * Node runtime only.
 */

import { NextResponse } from 'next/server';
import { timingSafeEqual } from '@/lib/timing';
import { SESSION_COOKIE, verifySession, type SessionPayload } from '@/lib/auth/session';
import { getTrustedIP } from '@/lib/request';
import { limitStrict, makeRatelimit } from '@/lib/ratelimit';
import { authEnv, isProduction, runtimeEnv } from '@/lib/env';
import { ADMIN_URL, SITE_ORIGIN_RE, SITE_URL, escapeRegExp } from '@/lib/constants';
import { addressHolder } from '@/lib/visitors/network';
import { getSessionEpoch } from '@/lib/webauthn/store';

type HeaderBag = { headers: { get(name: string): string | null } };
type CookieBag = {
  cookies: { get(name: string): { value: string } | undefined };
};

export type AdminGranted = {
  ok: true;
  via: 'session' | 'token';
  session: SessionPayload | null;
};

export type AdminAuth = AdminGranted | { ok: false; status: number; error: string };

export { enrollmentBlockedReason } from '@/lib/auth/enrollment';

export function sessionSecret(): string | undefined {
  return authEnv().KEYSTATIC_SESSION_SECRET;
}

// Every x-enroll-token attempt is charged here before it is answered, so no
// endpoint can become an unthrottled brute-force oracle for the token.
const tokenLimit = makeRatelimit('keystatic:token', 5, '15 m');

// Non-IP-keyed backstop, mirroring the whisper quiz limiter. The per-IP bucket
// above is exactly what a residential proxy pool defeats — rotate the egress IP
// and every request gets a fresh budget. One global bucket can't be evaded by
// rotating anything. 50 per 15 min is far above real use (one owner pasting one
// token) and far below a useful brute force.
const globalTokenLimit = makeRatelimit('keystatic:token-global', 50, '15 m');

// From this length on (`openssl rand -hex 32` makes 64), guessing is hopeless at
// any rate, so the right token does not depend on the shared bucket: attempts by
// others must not be able to close recovery. A shorter one stays under it.
const LONG_TOKEN = 32;

/**
 * False when the caller has exhausted their token attempt budget: their
 * address's own and, unless `ownBudgetOnly`, the site-wide one.
 *
 * Fails CLOSED in production — no limiter store, an Upstash error or an Upstash
 * timeout all refuse — because without metering the token is an open
 * brute-force oracle for passkey enrollment. Local dev (no Upstash configured)
 * is unaffected and keeps working.
 */
async function limitTokenAttempt(
  req: HeaderBag,
  ownBudgetOnly: boolean
): Promise<boolean> {
  const inProd = isProduction();
  if (!tokenLimit || !globalTokenLimit) return !inProd;
  try {
    // getTrustedIP, not getIP: this keys a security decision, and getIP's
    // fallbacks are client-settable — an attacker could mint a fresh bucket per
    // request just by incrementing an x-forwarded-for header.
    const ip = getTrustedIP(req);
    // Skip 'unknown' per the convention elsewhere: one shared bucket would let a
    // single bad request lock out everyone behind that fallback key. The global
    // backstop below still meters these.
    if (ip !== 'unknown' && !(await limitStrict(tokenLimit, addressHolder(ip))))
      return false;
    return ownBudgetOnly || (await limitStrict(globalTokenLimit, 'all'));
  } catch {
    return !inProd;
  }
}

// A Redis read that never answers must not hold a privileged request open until
// the platform kills it: past this, the epoch counts as unreadable.
const EPOCH_TIMEOUT_MS = 2000;

export type SessionStanding = 'current' | 'revoked' | 'unavailable';

/**
 * Whether a verified session was minted under the current session epoch
 * (lib/webauthn/store.ts). A cookie without an epoch counts as epoch 0, so the
 * sessions minted before epochs existed live until the first revocation.
 *
 * In production an unreadable epoch (no Redis, an Upstash error, a timeout) is
 * 'unavailable', which every caller treats as a refusal: a stolen cookie must
 * not outlive its revocation just because Redis is down. Outside production it
 * is 'current', so local development keeps working without Upstash, as the
 * token limiter does.
 */
export async function sessionStanding(session: {
  ep?: number;
}): Promise<SessionStanding> {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => timeout.reject(new Error('session epoch read timed out')),
    EPOCH_TIMEOUT_MS
  );
  try {
    const epoch = await Promise.race([getSessionEpoch(), timeout.promise]);
    return (session.ep ?? 0) === epoch ? 'current' : 'revoked';
  } catch {
    return isProduction() ? 'unavailable' : 'current';
  } finally {
    clearTimeout(timer);
  }
}

export function jsonError(status: number, error: string): NextResponse {
  return NextResponse.json({ error }, { status });
}

/**
 * Origin allowlist — mirrors app/api/whisper/route.ts. A missing Origin header
 * is rejected, not waved through.
 */
export function checkOrigin(req: HeaderBag): boolean {
  const origin = req.headers.get('origin') ?? '';
  if (isProduction()) {
    // Exact origin only — a dangling CNAME on a subdomain would otherwise be a
    // valid CSRF origin for the admin API, since the allowlist is not a wildcard.
    // The admin host (docs/admin.md) is named exactly for the same reason.
    // On Vercel production every caller lives on the admin host (the site host
    // answers /api/auth/* and /api/dashboard/* with 404), so the public site's
    // origin is refused there: a page on it could otherwise force a sign-out.
    if (runtimeEnv().VERCEL_ENV === 'production') return origin === ADMIN_URL;
    if (SITE_ORIGIN_RE.test(origin)) return true;
    // Preview deploys only. Accepting any *.vercel.app in production would
    // admit an attacker-hosted page on that shared domain.
    return (
      runtimeEnv().VERCEL_ENV === 'preview' &&
      /^https:\/\/[a-z0-9-]+\.vercel\.app$/.test(origin)
    );
  }
  return new RegExp(`^(${escapeRegExp(SITE_URL)}|https?:\\/\\/localhost(:\\d+)?)$`).test(
    origin
  );
}

/**
 * Origin guard for idempotent reads. A missing Origin header is allowed —
 * browsers omit it on same-origin GET navigations/fetches, and a read leaks
 * nothing to a cross-site caller that CORS doesn't already block. A present
 * but wrong Origin is still rejected. Mutating verbs keep checkOrigin.
 */
export function checkOriginOrAbsent(req: HeaderBag): boolean {
  if (!req.headers.get('origin')) return true;
  return checkOrigin(req);
}

/**
 * Forces a CORS preflight, which blocks cross-site HTML-form POSTs. Compares
 * the MIME essence: `text/plain; charset=application/json` is still the
 * CORS-safelisted text/plain and sends no preflight.
 */
export function checkContentType(req: HeaderBag): boolean {
  const essence = (req.headers.get('content-type') ?? '').split(';')[0];
  return essence.trim().toLowerCase() === 'application/json';
}

/**
 * Accepts exactly one credential per request. A sent `x-enroll-token` header
 * is checked INSTEAD of the session cookie, so recovery works from a browser
 * that still holds a session, and a wrong token never falls back to the cookie.
 * No answer about a token is given before its attempt is metered; a cookie is
 * never metered, but it must
 * carry the current session epoch. Denies by default — including when
 * KEYSTATIC_SESSION_SECRET is missing.
 */
export async function requireAdmin(req: HeaderBag & CookieBag): Promise<AdminAuth> {
  const secret = sessionSecret();
  if (!secret) {
    return { ok: false, status: 503, error: 'auth misconfigured' };
  }

  const headerToken = req.headers.get('x-enroll-token');
  if (headerToken === null) {
    const session = await verifySession(req.cookies.get(SESSION_COOKIE)?.value, secret);
    if (!session) return { ok: false, status: 401, error: 'unauthorized' };
    const standing = await sessionStanding(session);
    if (standing === 'current') return { ok: true, via: 'session', session };
    if (standing === 'unavailable') {
      return { ok: false, status: 503, error: 'session check unavailable' };
    }
    return { ok: false, status: 401, error: 'unauthorized' };
  }

  const enrollToken = authEnv().KEYSTATIC_ENROLL_TOKEN;
  const right = enrollToken !== undefined && timingSafeEqual(headerToken, enrollToken);

  // Metered whether or not a token is configured, so the answer does not
  // reveal whether recovery is open.
  if (!(await limitTokenAttempt(req, right && enrollToken.length >= LONG_TOKEN))) {
    return { ok: false, status: 429, error: 'too many attempts' };
  }

  if (right) {
    return { ok: true, via: 'token', session: null };
  }
  return { ok: false, status: 401, error: 'unauthorized' };
}
