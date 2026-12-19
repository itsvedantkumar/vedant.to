/**
 * Stateless admin session cookie for the /keystatic gate.
 *
 * Dependency-free by construction: this module imports NOTHING but Web Crypto,
 * TextEncoder and atob/btoa. proxy.ts runs on the Node.js runtime as of Next 16
 * (proxy cannot be configured onto the Edge runtime), so Node builtins would no
 * longer break the bundle the way they did when this was edge middleware. The
 * discipline stays anyway: nine modules import this one, including proxy.ts,
 * which is on the path of every /keystatic request, and pulling Redis or
 * @simplewebauthn in here would put them all on that path too.
 *
 * Format:  <b64url(payload JSON)>.<b64url(HMAC-SHA256 of part 0)>
 *
 * Sessions are signed, not stored. Each one carries the session epoch it was
 * minted under (`ep`); the privileged routes compare it with the current epoch
 * in Redis (requireAdmin in lib/auth/guard.ts), and logout or a passkey removal
 * bumps that epoch, which revokes every outstanding session. This module only
 * carries the claim; it never reads Redis. Rotating KEYSTATIC_SESSION_SECRET
 * still invalidates every session too, including for proxy.ts's page gate.
 *
 * The owner mark (signOwnerMark) uses the same format and key with its own
 * `sub`, so neither verifier accepts the other's token.
 */

export const SESSION_COOKIE = 'ks_session';
export const CHALLENGE_COOKIE = 'ks_chal';
export const SESSION_TTL_SEC = 12 * 60 * 60; // 12h
export const CHALLENGE_TTL_SEC = 300; // 5m
/** 400 days, the most browsers keep a cookie. */
export const OWNER_TTL_SEC = 34_560_000;

// Guard against pathological input before doing any crypto work.
const MAX_COOKIE_LEN = 512;

export type SessionPayload = {
  v: 1;
  sub: 'admin';
  /** Always 'passkey': a passkey assertion is the only thing that mints a session. */
  m: 'passkey';
  /** First 16 chars of the credential id that minted this session. */
  cid?: string;
  /**
   * Session epoch at mint time. Absent on cookies minted before epochs existed;
   * those count as epoch 0, so they live until the first revocation.
   */
  ep?: number;
  iat: number;
  exp: number;
  jti: string;
};

export function bytesToB64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64UrlToBytes(s: string): Uint8Array<ArrayBuffer> {
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function hmacKey(secret: string, usage: KeyUsage[]): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    usage
  );
}

export async function signSession(
  claims: Pick<SessionPayload, 'm'> & Partial<Pick<SessionPayload, 'cid' | 'ep'>>,
  secret: string,
  ttlSec: number = SESSION_TTL_SEC
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const jtiBytes = new Uint8Array(8);
  crypto.getRandomValues(jtiBytes);
  const payload: SessionPayload = {
    v: 1,
    sub: 'admin',
    m: claims.m,
    ...(claims.cid ? { cid: claims.cid.slice(0, 16) } : {}),
    ...(claims.ep !== undefined ? { ep: claims.ep } : {}),
    iat: now,
    exp: now + ttlSec,
    jti: bytesToB64Url(jtiBytes),
  };
  return signed(payload, secret);
}

/** `<b64url(payload JSON)>.<b64url(HMAC-SHA256 of part 0)>`. */
async function signed(payload: object, secret: string): Promise<string> {
  const body = bytesToB64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await hmacKey(secret, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
  return `${body}.${bytesToB64Url(new Uint8Array(sig))}`;
}

function isEpoch(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * The payload of a correctly signed token, unchecked beyond its signature, or
 * null. Throws on malformed input; its callers catch.
 */
async function signedPayload(
  cookie: string | undefined,
  secret: string | undefined
): Promise<Record<string, unknown> | null> {
  if (!cookie || !secret) return null;
  if (cookie.length > MAX_COOKIE_LEN) return null;
  const parts = cookie.split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  if (!body || !sig) return null;

  const key = await hmacKey(secret, ['verify']);
  // crypto.subtle.verify is constant-time.
  const ok = await crypto.subtle.verify(
    'HMAC',
    key,
    b64UrlToBytes(sig),
    new TextEncoder().encode(body)
  );
  if (!ok) return null;

  const payload: unknown = JSON.parse(new TextDecoder().decode(b64UrlToBytes(body)));
  return typeof payload === 'object' && payload !== null
    ? (payload as Record<string, unknown>)
    : null;
}

/**
 * Returns the payload when the cookie is well-formed, correctly signed and
 * unexpired. Returns null on ANY problem — never throws. An exception thrown
 * inside proxy.ts fails the whole request rather than declining the cookie,
 * which would turn a malformed cookie into a 500 on the auth gate.
 */
export async function verifySession(
  cookie: string | undefined,
  secret: string | undefined
): Promise<SessionPayload | null> {
  try {
    const payload = (await signedPayload(cookie, secret)) as SessionPayload | null;
    if (!payload) return null;

    if (payload.v !== 1) return null;
    if (payload.sub !== 'admin') return null;
    // Rejects the retired 'password' sessions still within their 12 h lifetime.
    if (payload.m !== 'passkey') return null;
    if (typeof payload.exp !== 'number') return null;
    if (payload.exp <= Math.floor(Date.now() / 1000)) return null;
    if ('ep' in payload && !isEpoch(payload.ep)) return null;

    return payload;
  } catch {
    return null;
  }
}

/**
 * The owner mark: a signed token saying "this browser signed in to admin",
 * kept for 400 days in the HttpOnly `own` cookie (lib/analytics.ts) until it
 * signs out there. Its `sub` is not a session's, so it opens nothing.
 */
export function signOwnerMark(secret: string): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + OWNER_TTL_SEC;
  return signed({ v: 1, sub: 'owner-mark', exp }, secret);
}

/**
 * True for a correctly signed, unexpired owner mark. False on anything else
 * (a made-up value, a session token, no secret); never throws.
 */
export async function verifyOwnerMark(
  cookie: string | undefined,
  secret: string | undefined
): Promise<boolean> {
  try {
    const payload = await signedPayload(cookie, secret);
    return (
      payload !== null &&
      payload.v === 1 &&
      payload.sub === 'owner-mark' &&
      typeof payload.exp === 'number' &&
      payload.exp > Math.floor(Date.now() / 1000)
    );
  } catch {
    return false;
  }
}

/**
 * Set-Cookie value for the session. `Secure` is omitted outside production so
 * http://localhost works; `SameSite=Lax` is load-bearing — Keystatic's GitHub
 * OAuth callback arrives as a top-level cross-site GET and `Strict` would drop
 * the cookie on that hop.
 */
export function sessionCookie(value: string, maxAge: number): string {
  const attrs = [
    `${SESSION_COOKIE}=${value}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${maxAge}`,
  ];
  if (process.env.NODE_ENV === 'production') attrs.push('Secure');
  return attrs.join('; ');
}

export function clearSessionCookie(): string {
  return sessionCookie('', 0);
}

export function challengeCookie(value: string, maxAge: number): string {
  const attrs = [
    `${CHALLENGE_COOKIE}=${value}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Max-Age=${maxAge}`,
  ];
  if (process.env.NODE_ENV === 'production') attrs.push('Secure');
  return attrs.join('; ');
}

export function clearChallengeCookie(): string {
  return challengeCookie('', 0);
}
