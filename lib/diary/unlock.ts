/**
 * The browser half of the diary's passkeys (docs/diary.md). One passkey
 * assertion does two jobs: the server verifies it and mints the diary
 * session, and its PRF output, which never leaves this page, unlocks the
 * data key. Adding a passkey is a registration that must report PRF enabled.
 */

import { startAuthentication, startRegistration } from '@simplewebauthn/browser';
import type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
} from '@simplewebauthn/browser';
import { DIARY_PROOF_HEADER, PRF_SALT, type KeyWrap } from '@/lib/diary/crypto.mjs';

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

/**
 * The registration as the server receives it: of its extension outputs only
 * whether PRF is enabled, which decides whether the server saves it.
 */
export function toServerRegistration(
  response: RegistrationResponseJSON
): RegistrationResponseJSON {
  const { clientExtensionResults } = response as unknown as WithPrfResults;
  const enabled = clientExtensionResults.prf?.enabled === true;
  return {
    ...response,
    clientExtensionResults: {
      prf: { enabled },
    } as RegistrationResponseJSON['clientExtensionResults'],
  };
}

const SETUP_FRAGMENT = /^#setup=([A-Za-z0-9_-]{43})$/;

/** The setup code in a `#setup=<code>` fragment, or null. */
export function readSetupFragment(hash: string): string | null {
  return SETUP_FRAGMENT.exec(hash)?.[1] ?? null;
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
 * holding the key raw: this passkey's KEK (non-extractable) and its wrap; and
 * the manage proof, derived from the raw key before it was zeroed, which
 * every request that changes or deletes anything sends (X-Diary-Proof).
 */
export type KeyHolder = { kek: CryptoKey; wrap: KeyWrap; cid: string; proof: string };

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

const ceremonyFailure = (err: unknown) => {
  const name = err instanceof Error ? err.name : '';
  return name === 'NotAllowedError' || name === 'AbortError' ? 'cancelled' : 'refused';
};

/**
 * Runs the passkey ceremony against /api/diary/unlock/*. On success the diary
 * session cookie is set; the caller decides what the PRF output unlocks.
 * `credential` (a credential id) offers that one passkey alone.
 */
export async function passkeyUnlock(credential?: string): Promise<Unlocked> {
  let optionsRes: Response;
  try {
    optionsRes = await fetch('/api/diary/unlock/options', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify(credential ? { credential } : {}),
    });
  } catch {
    throw new UnlockError('unavailable');
  }
  if (optionsRes.status === 409) throw new UnlockError('no-passkeys');
  if (!optionsRes.ok) throw new UnlockError('unavailable');
  let options: PublicKeyCredentialRequestOptionsJSON;
  try {
    options = await optionsRes.json();
  } catch {
    throw new UnlockError('unavailable');
  }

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
    throw new UnlockError(ceremonyFailure(err));
  }

  const prf = prfOutput(response);
  let body: Omit<Unlocked, 'prf'>;
  try {
    const verifyRes = await fetch('/api/diary/unlock/verify', {
      method: 'POST',
      headers: JSON_HEADERS,
      body: JSON.stringify(toServerAssertion(response)),
    });
    if (verifyRes.status >= 400 && verifyRes.status < 500) {
      throw new UnlockError('refused');
    }
    if (!verifyRes.ok) throw new UnlockError('unavailable');
    body = await verifyRes.json();
  } catch (err) {
    throw err instanceof UnlockError ? err : new UnlockError('unavailable');
  }
  return {
    credential: body.credential,
    initialized: body.initialized,
    wrap: body.wrap,
    prf,
  };
}

/**
 * Why adding a passkey failed, in the page's words (components/diary/notice).
 * 'unlock-again' is the one the caller acts on: a fresh unlock, then retry.
 */
export type EnrollFailure =
  | 'cancelled'
  | 'refused'
  | 'unavailable'
  | 'ended'
  | 'unlock-again'
  | 'enroll-no-prf'
  | 'enroll-exists'
  | 'enroll-full'
  | 'setup-expired'
  | 'setup-used';

export class EnrollError extends Error {
  readonly reason: EnrollFailure;
  constructor(reason: EnrollFailure) {
    super(reason);
    this.reason = reason;
    this.name = 'EnrollError';
  }
}

/** What an /api/diary/enroll/* refusal means, from its status and error. */
export function enrollFailure(status: number, error: unknown): EnrollFailure {
  if (status === 400) return error === 'no prf' ? 'enroll-no-prf' : 'refused';
  if (status === 401) {
    if (error === 'unlock again') return 'unlock-again';
    return error === 'setup code expired' ? 'setup-expired' : 'ended';
  }
  if (status === 409) {
    if (error === 'diary already set up') return 'setup-used';
    return error === 'too many passkeys' ? 'enroll-full' : 'enroll-exists';
  }
  return status >= 400 && status < 429 ? 'refused' : 'unavailable';
}

/** The `error` a diary route answered with, or null. */
export async function errorOf(res: Response): Promise<unknown> {
  return res
    .json()
    .then((b: { error?: unknown }) => b.error)
    .catch(() => null);
}

async function refusal(res: Response): Promise<EnrollError> {
  return new EnrollError(enrollFailure(res.status, await errorOf(res)));
}

/**
 * Who asks to add a passkey: a setup code for the first one, the open
 * diary's manage proof (with its session) for every later one.
 */
export type EnrollWith = { setup: string } | { proof: string };

/**
 * Makes a diary passkey through /api/diary/enroll/*. Returns its credential
 * id. Mints no session: the caller unlocks with it next.
 */
export async function passkeyEnroll(auth: EnrollWith): Promise<string> {
  const body = 'setup' in auth ? { setup: auth.setup } : {};
  const headers =
    'proof' in auth
      ? { ...JSON_HEADERS, [DIARY_PROOF_HEADER]: auth.proof }
      : JSON_HEADERS;
  let options: PublicKeyCredentialCreationOptionsJSON;
  try {
    const res = await fetch('/api/diary/enroll/options', {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    if (!res.ok) throw await refusal(res);
    options = await res.json();
  } catch (err) {
    throw err instanceof EnrollError ? err : new EnrollError('unavailable');
  }

  let response: RegistrationResponseJSON;
  try {
    // The options carry `extensions: {prf: {}}`, which startRegistration
    // passes to navigator.credentials.create untouched.
    response = await startRegistration({ optionsJSON: options });
  } catch (err) {
    throw new EnrollError(
      err instanceof Error && err.name === 'InvalidStateError'
        ? 'enroll-exists'
        : ceremonyFailure(err)
    );
  }

  try {
    const res = await fetch('/api/diary/enroll/verify', {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...body, response: toServerRegistration(response) }),
    });
    if (!res.ok) throw await refusal(res);
  } catch (err) {
    throw err instanceof EnrollError ? err : new EnrollError('unavailable');
  }
  return response.id;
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

/**
 * Whether the server has ended this page's session (its passkey removed or
 * suspended from another device, say): one small GET, true only on 401.
 * Offline or a server error says nothing about the session.
 */
export async function sessionEnded(): Promise<boolean> {
  try {
    return (await fetch('/api/diary/passkeys')).status === 401;
  } catch {
    return false;
  }
}
