/**
 * Shared checks for the /api/diary/* route handlers (docs/diary.md). Node
 * runtime only. Order in a data route: host (404) → session (401/503) →
 * origin (403) → JSON (or, for a sealed upload, octet-stream) content type
 * (415) → length (411/413) → manage proof,
 * on routes that change who can open the diary or delete (401/403) →
 * schema (400).
 *
 * Nothing here logs a request, a body or an error object: the diary's bodies
 * are ciphertext, but its errors may quote them.
 */

import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { sessionSecret, sessionStanding } from '@/lib/auth/guard';
import { diaryCredentialLive } from '@/lib/diary/credentials';
import { DIARY_PROOF_HEADER, manageProofHash } from '@/lib/diary/crypto.mjs';
import { diaryOrigin } from '@/lib/diary/host';
import {
  DIARY_REFRESH_AFTER_SEC,
  DIARY_SESSION_COOKIE,
  diarySessionCookie,
  signDiarySession,
  verifyDiarySession,
  type DiarySession,
} from '@/lib/diary/session';
import { getManageHash } from '@/lib/diary/store';
import { diaryProofSchema } from '@/lib/validation';

type HeaderBag = { headers: { get(name: string): string | null } };
type CookieBag = { cookies: { get(name: string): { value: string } | undefined } };

/** JSON, never cached, plus any refreshed session cookie. */
export function diaryJson(
  body: unknown,
  status = 200,
  refresh: string | null = null
): NextResponse {
  const res = NextResponse.json(body, { status });
  res.headers.set('Cache-Control', 'no-store');
  if (refresh) res.headers.append('Set-Cookie', refresh);
  return res;
}

export const diaryError = (status: number, error: string) => diaryJson({ error }, status);

/** 404 off the diary host: on the public site, the diary's API does not exist. */
export function requireDiaryHost(req: HeaderBag): NextResponse | null {
  return diaryOrigin(req) ? null : diaryError(404, 'not found');
}

/**
 * The exact diary origin. `allowAbsent` for idempotent reads, where browsers
 * omit Origin on same-origin GETs; a present but wrong Origin is still refused.
 */
export function checkDiaryOrigin(req: HeaderBag, { allowAbsent = false } = {}): boolean {
  const origin = req.headers.get('origin');
  if (!origin) return allowAbsent;
  return origin === diaryOrigin(req);
}

/** Whether the request's content type (its MIME essence) is `type`. */
function hasContentType(req: HeaderBag, type: string): boolean {
  const essence = (req.headers.get('content-type') ?? '').split(';')[0];
  return essence.trim().toLowerCase() === type;
}

/** Forces a CORS preflight, which blocks cross-site form posts (MIME essence). */
export function isJsonRequest(req: HeaderBag): boolean {
  return hasContentType(req, 'application/json');
}

/**
 * Refuses a body before reading it: a missing length (chunked upload) is 411,
 * an oversized one 413. The schema caps each field again after parsing.
 */
export function requireBodyLength(req: HeaderBag, max: number): NextResponse | null {
  const raw = req.headers.get('content-length');
  if (raw === null || !/^\d+$/.test(raw)) return diaryError(411, 'length required');
  if (Number(raw) > max) return diaryError(413, 'too large');
  return null;
}

/** Whether the diary origin is https, which decides the cookies' Secure flag. */
export const isSecureOrigin = (req: HeaderBag) =>
  (diaryOrigin(req) ?? '').startsWith('https://');

/**
 * Any store failure: Redis unreachable or unconfigured, or a stored value
 * that fails its schema. Logged by kind only; the error itself never reaches
 * a log or the response.
 */
export function diaryUnavailable(err: unknown): NextResponse {
  const kind = err instanceof Error ? err.name : 'unknown';
  console.error(`[diary] store unavailable (${kind})`);
  return diaryError(503, 'diary unavailable');
}

export type DiaryAuth =
  | { ok: true; session: DiarySession; refresh: string | null }
  | { ok: false; response: NextResponse };

/**
 * The diary session, checked against the shared session epoch and against
 * its passkey: removing or suspending a passkey ends every session it opened.
 * Refreshes the cookie (sliding 30 minutes) once it is five minutes old; the
 * refresh never moves `auth`, so 12 hours after the passkey unlock it ends
 * regardless.
 */
export async function requireDiarySession(
  req: HeaderBag & CookieBag
): Promise<DiaryAuth> {
  const secret = sessionSecret();
  if (!secret) return { ok: false, response: diaryError(503, 'diary misconfigured') };

  const session = await verifyDiarySession(
    req.cookies.get(DIARY_SESSION_COOKIE)?.value,
    secret
  );
  if (!session) return { ok: false, response: diaryError(401, 'locked') };

  const standing = await sessionStanding(session);
  if (standing === 'unavailable') {
    return { ok: false, response: diaryError(503, 'session check unavailable') };
  }
  if (standing === 'revoked') return { ok: false, response: diaryError(401, 'locked') };

  let live: boolean;
  try {
    live = await diaryCredentialLive(session.cid);
  } catch {
    return { ok: false, response: diaryError(503, 'session check unavailable') };
  }
  if (!live) return { ok: false, response: diaryError(401, 'locked') };

  let refresh: string | null = null;
  if (Math.floor(Date.now() / 1000) - session.iat >= DIARY_REFRESH_AFTER_SEC) {
    const next = await signDiarySession(
      { cid: session.cid, ep: session.ep, auth: session.auth },
      secret
    );
    refresh = diarySessionCookie(next.value, next.maxAge, isSecureOrigin(req));
  }
  return { ok: true, session, refresh };
}

/**
 * The manage proof (lib/diary/crypto.mjs manageProof) in X-Diary-Proof: only
 * a page holding the data key can make it, so a stolen session cookie alone
 * changes nothing. Its SHA-256 is compared with diary:manage in constant
 * time. 401 without one, 403 for a wrong or malformed one (or no diary).
 */
export async function requireDiaryProof(req: HeaderBag): Promise<NextResponse | null> {
  const header = req.headers.get(DIARY_PROOF_HEADER);
  if (!header) return diaryError(401, 'proof required');
  const parsed = diaryProofSchema.safeParse(header);
  let stored: string | null;
  try {
    stored = await getManageHash();
  } catch (err) {
    return diaryUnavailable(err);
  }
  if (!parsed.success || stored === null) return diaryError(403, 'bad proof');
  const given = Buffer.from(await manageProofHash(parsed.data));
  const want = Buffer.from(stored);
  if (given.length !== want.length || !timingSafeEqual(given, want)) {
    return diaryError(403, 'bad proof');
  }
  return null;
}

/**
 * The checks every data route runs, in order: diary host (404), session
 * (401/503), origin (403; absent allowed on reads). Body routes add
 * `body: max` for the content type (415) and length (411/413) checks: JSON,
 * or with `bytes` application/octet-stream (a sealed upload; no form can
 * send either, so both force a CORS preflight); `manage` adds the manage
 * proof (401/403).
 */
export async function requireDiaryAccess(
  req: HeaderBag & CookieBag,
  {
    read = false,
    body,
    bytes = false,
    manage = false,
  }: { read?: boolean; body?: number; bytes?: boolean; manage?: boolean } = {}
): Promise<DiaryAuth> {
  const offHost = requireDiaryHost(req);
  if (offHost) return { ok: false, response: offHost };
  const auth = await requireDiarySession(req);
  if (!auth.ok) return auth;
  if (!checkDiaryOrigin(req, { allowAbsent: read })) {
    return { ok: false, response: diaryError(403, 'bad origin') };
  }
  if (body !== undefined) {
    const type = bytes ? 'application/octet-stream' : 'application/json';
    if (!hasContentType(req, type)) {
      return { ok: false, response: diaryError(415, `expected ${type}`) };
    }
    const tooBig = requireBodyLength(req, body);
    if (tooBig) return { ok: false, response: tooBig };
  }
  if (manage) {
    const refused = await requireDiaryProof(req);
    if (refused) return { ok: false, response: refused };
  }
  return auth;
}
