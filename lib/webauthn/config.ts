/**
 * Relying-party identity + capability checks for the /keystatic passkey gate
 * and the diary unlock. Node runtime only (imported by app/api/auth/** and
 * app/api/diary/**).
 */

import { redis } from '@/lib/redis';
import { authEnv, runtimeEnv } from '@/lib/env';
import { ADMIN_URL, DIARY_HOST, SITE_HOST, SITE_NAME } from '@/lib/constants';
import { DIARY_DEV_HOST } from '@/lib/diary/headers.mjs';
import { diaryOrigin } from '@/lib/diary/host';

const PROD_RP_ID = authEnv().KEYSTATIC_RP_ID || SITE_HOST;

/**
 * Single admin, forever — so every passkey shares one user handle and the OS
 * groups them under a single entry. Changing this orphans existing passkeys in
 * the OS UI (they still verify; lookup is by credential id, not user handle).
 */
export const WEBAUTHN_USER_ID = new TextEncoder().encode('keystatic-admin');
export const WEBAUTHN_USER_NAME = `admin@${SITE_HOST}`;
export const WEBAUTHN_USER_DISPLAY_NAME = SITE_NAME;

/**
 * The diary's one owner. Its passkeys live under their own relying party (the
 * diary host), so the OS lists them apart from the CMS's.
 */
export const DIARY_USER_ID = new TextEncoder().encode('diary-owner');
export const DIARY_USER_NAME = 'diary';

export type RelyingParty = {
  rpID: string;
  rpName: string;
  origins: string[];
};

/**
 * rpID and expected origins are pinned per environment — never derived from the
 * Host header in production, which an attacker controls on some edge configs.
 * Origin comparison in @simplewebauthn is a literal string match, so entries
 * must be exact and unslashed.
 */
export function getRelyingParty(req: {
  headers: { get(name: string): string | null };
}): RelyingParty {
  const rpName = SITE_NAME;

  const { VERCEL_ENV, VERCEL_URL } = runtimeEnv();

  // Production signs in on the admin host alone (docs/admin.md). The rpID stays
  // the site's, which the admin subdomain may claim, so passkeys enrolled
  // before the move keep working.
  if (VERCEL_ENV === 'production') {
    return { rpID: PROD_RP_ID, rpName, origins: [ADMIN_URL] };
  }

  if (VERCEL_ENV === 'preview') {
    const host = req.headers.get('x-forwarded-host') ?? VERCEL_URL ?? '';
    // Only trust the forwarded host on preview, and only for vercel.app domains.
    if (host.endsWith('.vercel.app')) {
      return { rpID: host, rpName, origins: [`https://${host}`] };
    }
    return { rpID: PROD_RP_ID, rpName, origins: [`https://${PROD_RP_ID}`] };
  }

  return {
    rpID: 'localhost',
    rpName,
    origins: ['http://localhost:3000', 'http://localhost:3001'],
  };
}

/**
 * The diary's relying party: rpID is the diary host itself, never the apex,
 * so its passkeys answer only pages on the diary host. A page anywhere else
 * on the site cannot ask the browser for a diary passkey, or for its PRF
 * output. The diary origin is the only expected origin. Null off the diary
 * host. Outside production the diary is diary.localhost.
 */
export function getDiaryRelyingParty(req: {
  headers: { get(name: string): string | null };
}): RelyingParty | null {
  const origin = diaryOrigin(req);
  if (!origin) return null;
  const rpID = runtimeEnv().VERCEL_ENV === 'production' ? DIARY_HOST : DIARY_DEV_HOST;
  return { rpID, rpName: 'diary', origins: [origin] };
}

/** Passkeys need Redis for credential + challenge storage. */
export function isPasskeysAvailable(): boolean {
  return redis !== null;
}
