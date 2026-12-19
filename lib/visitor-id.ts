// The reader's one long-lived id: set by the site's server (proxy.ts) on every
// public page load, so it lasts as long as a browser keeps a first-party
// server cookie (400 days, renewed each visit), even where script storage is
// wiped sooner. The page script hands the same id to PostHog
// (instrumentation-client.ts), so server and browser events share one person.
// No imports beyond constants: the page script loads this too.
import { SITE_HOST } from '@/lib/constants';
import type { Did } from '@/lib/visitors/kind.mjs';

export const VISITOR_COOKIE = 'vid';

/**
 * What the reader did, as their page script last reported it (`0` nothing,
 * `s` stayed, `c` clicked; lib/visitors/kind.mjs), set by `/api/seen` and
 * raised by the proxy on a return visit. Absent means the page script has
 * never reported from this browser.
 */
export const DID_COOKIE = 'vd';

/**
 * Set by the proxy once a page load arrives with a valid visitor id: this
 * browser has come back, which counts as staying (`s`). Apart from `vd`, which
 * marks a browser whose page script has reported and which a report's answer
 * overwrites, so a report from a returning reader still knows it returned.
 */
export const RETURN_COOKIE = 'vr';

const VISITOR_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The longest PostHog cookie value read; posthog-js keeps its own far below this. */
const POSTHOG_COOKIE_MAX = 4096;

/** True for a lowercase UUID, the only shape a visitor id may take. */
export function isVisitorId(value: unknown): value is string {
  return typeof value === 'string' && VISITOR_ID.test(value);
}

/**
 * Set-Cookie value for the visitor id; 400 days, the most browsers keep. Not
 * HttpOnly: the page script reads it. On the site host it covers every
 * subdomain; anywhere else (previews, local) it stays host-only, and only
 * local hosts drop Secure, since they are served over http.
 */
export function visitorCookie(id: string, hostname: string): string {
  return `${VISITOR_COOKIE}=${id}${scopeOf(hostname)}`;
}

/** The id cookie's attributes on `hostname`, from `; Domain` or `; Path` on. */
function scopeOf(hostname: string): string {
  const domain = hostname === SITE_HOST ? `; Domain=${SITE_HOST}` : '';
  const secure = hostname === 'localhost' || hostname === '127.0.0.1' ? '' : '; Secure';
  return `${domain}; Path=/; Max-Age=34560000; SameSite=Lax${secure}`;
}

/**
 * Set-Cookie value for what the reader did: the id cookie's scope and
 * lifetime, and HttpOnly, since only the server reads it.
 */
export function didCookie(value: '0' | 's' | 'c', hostname: string): string {
  return `${DID_COOKIE}=${value}${scopeOf(hostname)}; HttpOnly`;
}

/**
 * Set-Cookie value marking a return visit: the id cookie's scope and
 * lifetime, and HttpOnly, since only the server reads it.
 */
export function returnCookie(hostname: string): string {
  return `${RETURN_COOKIE}=1${scopeOf(hostname)}; HttpOnly`;
}

/** The level a `vd` cookie holds, or null when it is absent or malformed. */
export function didOf(value: string | undefined): Did | null {
  if (value === '0') return '';
  return value === 's' || value === 'c' ? value : null;
}

/** The value of the cookie `name` in a Cookie header (or `document.cookie`), undecoded. */
function cookieValues(header: string, name: string): string[] {
  const prefix = `${name}=`;
  return header
    .split(/;\s*/)
    .filter((entry) => entry.startsWith(prefix))
    .map((entry) => entry.slice(prefix.length));
}

/**
 * The anonymous id posthog-js already stored for this reader, from its
 * `ph_<token>_posthog` cookie in the Cookie `header`, so a reader known before
 * the server id existed keeps that id. Null when the cookie is missing,
 * oversized, not JSON, or its id is not a visitor id (an identified id never
 * is).
 */
export function adoptedId(header: string): string | null {
  const token = process.env.NEXT_PUBLIC_POSTHOG_KEY;
  if (!token) return null;
  const [raw] = cookieValues(header, `ph_${token}_posthog`);
  if (raw === undefined || raw.length > POSTHOG_COOKIE_MAX) return null;
  try {
    const stored: unknown = JSON.parse(decodeURIComponent(raw));
    const id =
      typeof stored === 'object' && stored !== null && 'distinct_id' in stored
        ? stored.distinct_id
        : null;
    return isVisitorId(id) ? id : null;
  } catch {
    return null;
  }
}

/**
 * posthog-js's `bootstrap` for the first valid visitor id in
 * `document.cookie`, or null. As an anonymous id it replaces whatever id the
 * script stored, so the server's id wins after a browser wipes script storage.
 */
export function visitorBootstrap(
  cookie: string
): { distinctID: string; isIdentifiedID: false } | null {
  const id = cookieValues(cookie, VISITOR_COOKIE).find(isVisitorId);
  return id ? { distinctID: id, isIdentifiedID: false } : null;
}

/** A fresh UUIDv7: 48-bit millisecond time, version 7, RFC 9562 variant, random rest. */
export function newVisitorId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let ms = Date.now();
  for (let i = 5; i >= 0; i--) {
    bytes[i] = ms % 256;
    ms = Math.floor(ms / 256);
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
