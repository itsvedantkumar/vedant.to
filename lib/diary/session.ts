/**
 * The diary's session cookie (docs/diary.md, "Sessions"). Separate from the
 * CMS's ks_session in every way that matters:
 *
 * - its own cookie names, host-only (no Domain), SameSite=Strict;
 * - its own HMAC key, derived from KEYSTATIC_SESSION_SECRET with HKDF under a
 *   diary label, so neither cookie's signature verifies as the other;
 * - `sub: 'diary'`, which verifySession (lib/auth/session.ts) refuses, and
 *   which verifyDiarySession requires.
 *
 * It shares the session epoch (`ep`): a CMS logout or a CMS passkey removal
 * ends diary sessions too. A diary lock only clears the cookie; it never bumps
 * the shared epoch, which would log the CMS out. Removing or suspending a
 * diary passkey ends only the sessions that passkey opened: every request
 * checks the session's credential hash is still current (lib/diary/guard.ts).
 *
 * The session proves a passkey unlocked the diary recently. It is not what
 * protects the text: that is the data key, which never leaves the browser;
 * nor does it alone let anything change: that needs the manage proof, which
 * only a page holding the data key can make.
 *
 * Web Crypto only, like lib/auth/session.ts.
 */

import { b64UrlToBytes, bytesToB64Url } from '@/lib/auth/session';

export const DIARY_SESSION_COOKIE = 'diary_session';
export const DIARY_CHALLENGE_COOKIE = 'diary_chal';
/** Sliding: each authorised request after DIARY_REFRESH_AFTER_SEC re-mints it. */
export const DIARY_IDLE_SEC = 30 * 60;
/** Absolute: a fresh passkey unlock is needed this long after the last one. */
export const DIARY_MAX_SEC = 12 * 60 * 60;
export const DIARY_REFRESH_AFTER_SEC = 5 * 60;
const CHALLENGE_TTL_SEC = 300;

const MAX_COOKIE_LEN = 512;

export type DiarySession = {
  v: 1;
  sub: 'diary';
  /** Credential hash (lib/diary/crypto.mjs credentialHash) of the unlocking passkey. */
  cid: string;
  /** Session epoch at the unlock. */
  ep: number;
  /** When the passkey unlocked the diary; unchanged by refreshes. */
  auth: number;
  iat: number;
  exp: number;
  jti: string;
};

const enc = new TextEncoder();

async function diaryKey(secret: string, usage: KeyUsage[]): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', enc.encode(secret), 'HKDF', false, [
    'deriveKey',
  ]);
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(0),
      info: enc.encode('diary-session-v1'),
    },
    base,
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    usage
  );
}

export async function signDiarySession(
  claims: { cid: string; ep: number; auth: number },
  secret: string
): Promise<{ value: string; maxAge: number }> {
  const now = Math.floor(Date.now() / 1000);
  const jti = new Uint8Array(8);
  crypto.getRandomValues(jti);
  const payload: DiarySession = {
    v: 1,
    sub: 'diary',
    cid: claims.cid,
    ep: claims.ep,
    auth: claims.auth,
    iat: now,
    exp: Math.min(now + DIARY_IDLE_SEC, claims.auth + DIARY_MAX_SEC),
    jti: bytesToB64Url(jti),
  };
  const body = bytesToB64Url(enc.encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign(
    'HMAC',
    await diaryKey(secret, ['sign']),
    enc.encode(body)
  );
  return {
    value: `${body}.${bytesToB64Url(new Uint8Array(sig))}`,
    maxAge: payload.exp - now,
  };
}

const isWholeSeconds = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/** The payload when the cookie is genuine, current and unexpired; else null. Never throws. */
export async function verifyDiarySession(
  cookie: string | undefined,
  secret: string | undefined
): Promise<DiarySession | null> {
  if (!cookie || !secret || cookie.length > MAX_COOKIE_LEN) return null;
  try {
    const [body, sig, extra] = cookie.split('.');
    if (!body || !sig || extra !== undefined) return null;
    const ok = await crypto.subtle.verify(
      'HMAC',
      await diaryKey(secret, ['verify']),
      b64UrlToBytes(sig),
      enc.encode(body)
    );
    if (!ok) return null;
    const p = JSON.parse(new TextDecoder().decode(b64UrlToBytes(body))) as DiarySession;
    const now = Math.floor(Date.now() / 1000);
    if (p.v !== 1 || p.sub !== 'diary') return null;
    if (typeof p.cid !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(p.cid)) return null;
    if (![p.ep, p.auth, p.iat, p.exp].every(isWholeSeconds)) return null;
    if (p.exp <= now || now - p.auth >= DIARY_MAX_SEC) return null;
    return p;
  } catch {
    return null;
  }
}

function cookie(name: string, value: string, maxAge: number, secure: boolean): string {
  const attrs = [
    `${name}=${value}`,
    'HttpOnly',
    'SameSite=Strict',
    'Path=/',
    `Max-Age=${maxAge}`,
  ];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

/** `secure` follows the diary origin's scheme: true on https, false on diary.localhost. */
export function diarySessionCookie(
  value: string,
  maxAge: number,
  secure: boolean
): string {
  return cookie(DIARY_SESSION_COOKIE, value, maxAge, secure);
}

export function clearDiarySessionCookie(secure: boolean): string {
  return cookie(DIARY_SESSION_COOKIE, '', 0, secure);
}

export function diaryChallengeCookie(nonce: string, secure: boolean): string {
  return cookie(DIARY_CHALLENGE_COOKIE, nonce, CHALLENGE_TTL_SEC, secure);
}

export function clearDiaryChallengeCookie(secure: boolean): string {
  return cookie(DIARY_CHALLENGE_COOKIE, '', 0, secure);
}
