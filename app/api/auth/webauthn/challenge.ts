import type { NextRequest } from 'next/server';
import { CHALLENGE_COOKIE } from '@/lib/auth/session';

/** What newNonce (lib/webauthn/store.ts) makes: a UUID's 32 lowercase hex digits. */
const NONCE = /^[0-9a-f]{32}$/;

/**
 * The challenge nonce the request's cookie names, or null without one or when
 * the value is not one an options route sets, so it never costs a Redis command.
 */
export function challengeNonce(req: NextRequest): string | null {
  const value = req.cookies.get(CHALLENGE_COOKIE)?.value;
  return value !== undefined && NONCE.test(value) ? value : null;
}
