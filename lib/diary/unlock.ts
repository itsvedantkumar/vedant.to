/**
 * The browser half of a diary unlock (docs/diary.md). One passkey assertion
 * does two jobs: the server verifies it and mints the diary session, and its
 * PRF output, which never leaves this page, unlocks the data key.
 */

import { startAuthentication } from '@simplewebauthn/browser';
import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser';
import { PRF_SALT, type KeyWrap } from '@/lib/diary/crypto.mjs';

/** @simplewebauthn's types predate PRF; the browser's shape, per WebAuthn L3. */
type WithPrfResults = {
  clientExtensionResults: { prf?: { enabled?: boolean; results?: { first?: unknown } } };
};

/** The PRF output an assertion carries, or null when the authenticator gave none. */
export function prfOutput(response: AuthenticationResponseJSON): ArrayBuffer | null {
  const { clientExtensionResults } = response as unknown as WithPrfResults;
  const first = clientExtensionResults.prf?.results?.first;
  if (first instanceof ArrayBuffer) return first;
  if (ArrayBuffer.isView(first)) {
    return new Uint8Array(first.buffer, first.byteOffset, first.byteLength).slice()
      .buffer;
  }
  return null;
}

/**
 * The assertion as the server receives it: every extension output dropped,
 * the PRF result above all. That result is the key to the diary key.
 */
export function toServerAssertion(
  response: AuthenticationResponseJSON
): AuthenticationResponseJSON {
  return { ...response, clientExtensionResults: {} };
}

export type UnlockFailure = 'no-passkeys' | 'cancelled' | 'refused' | 'unavailable';

export class UnlockError extends Error {
  readonly reason: UnlockFailure;
  constructor(reason: UnlockFailure) {
    super(reason);
    this.reason = reason;
    this.name = 'UnlockError';
  }
}

/**
 * What the open diary keeps to wrap its data key for another passkey without
 * holding the key raw: this passkey's KEK (non-extractable) and its wrap.
 */
export type KeyHolder = { kek: CryptoKey; wrap: KeyWrap; cid: string };

export type Unlocked = {
  /** Credential hash the server knows this passkey by. */
  credential: string;
  /** Whether the diary exists yet (its first unlock creates it). */
  initialized: boolean;
  /** The data key wrapped for this passkey, or null when it has none. */
  wrap: KeyWrap | null;
  /** The PRF output, or null when this passkey cannot produce one. */
  prf: ArrayBuffer | null;
};

const JSON_HEADERS = { 'Content-Type': 'application/json' };

/**
 * Runs the passkey ceremony against /api/diary/unlock/*. On success the diary
 * session cookie is set; the caller decides what the PRF output unlocks.
 */
export async function passkeyUnlock(): Promise<Unlocked> {
  let optionsRes: Response;
  try {
    optionsRes = await fetch('/api/diary/unlock/options', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: '{}',
    });
  } catch {
    throw new UnlockError('unavailable');
  }
  if (optionsRes.status === 409) throw new UnlockError('no-passkeys');
  if (!optionsRes.ok) throw new UnlockError('unavailable');
  const options = (await optionsRes.json()) as PublicKeyCredentialRequestOptionsJSON;

  let response: AuthenticationResponseJSON;
  try {
    // startAuthentication passes `extensions` to navigator.credentials.get
    // untouched, so the salt goes as bytes, as WebAuthn expects.
    const prf = { prf: { eval: { first: PRF_SALT } } };
    response = await startAuthentication({
      optionsJSON: {
        ...options,
        extensions: prf as PublicKeyCredentialRequestOptionsJSON['extensions'],
      },
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    throw new UnlockError(
      name === 'NotAllowedError' || name === 'AbortError' ? 'cancelled' : 'refused'
    );
  }

  const prf = prfOutput(response);
  let verifyRes: Response;
  try {
    verifyRes = await fetch('/api/diary/unlock/verify', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify(toServerAssertion(response)),
    });
  } catch {
    throw new UnlockError('unavailable');
  }
  if (verifyRes.status >= 400 && verifyRes.status < 500) throw new UnlockError('refused');
  if (!verifyRes.ok) throw new UnlockError('unavailable');
  const body = (await verifyRes.json()) as Omit<Unlocked, 'prf'>;
  return {
    credential: body.credential,
    initialized: body.initialized,
    wrap: body.wrap,
    prf,
  };
}

/** Ends the diary session; best effort, also from pagehide (keepalive). */
export function postLock(): void {
  fetch('/api/diary/lock', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: '{}',
    keepalive: true,
  }).catch(() => {});
}
