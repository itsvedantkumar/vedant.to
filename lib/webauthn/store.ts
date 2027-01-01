/**
 * Redis persistence for WebAuthn credentials and in-flight challenges.
 * Owns every `ks:*` key string — nothing else in the codebase should build one.
 * Node runtime only.
 */

import type { AuthenticatorTransportFuture } from '@simplewebauthn/server';
import { redis } from '@/lib/redis';
import { CHALLENGE_TTL_SEC } from '@/lib/auth/session';

const CREDS_SET = 'ks:wa:creds';
const credKey = (id: string) => `ks:wa:cred:${id}`;
const chalKey = (nonce: string) => `ks:wa:chal:${nonce}`;
/**
 * The signature counter lives in its own integer key, separate from the record.
 * It is the one field that needs a compare-and-set, and keeping it scalar means
 * the Lua below never has to decode/re-encode the credential JSON — cjson would
 * turn an empty `transports: []` into `{}` and `null` into a sentinel, quietly
 * changing the record's shape on every authentication.
 */
const ctrKey = (id: string) => `ks:wa:ctr:${id}`;
/**
 * `suspended` lives in its own key for the same reason the counter does:
 * updateCredential is a plain read-modify-write on credKey, and two callers
 * on the same unauthenticated verify path race on it — bumpCounter's clone
 * check writing `{suspended: true}` and the success path writing
 * `{lastUsedAt, backedUp, deviceType}`. If suspended stayed inside the JSON
 * record, a metadata writer that read the record *before* the suspend write
 * would overwrite it back to unset, silently un-suspending a clone-suspect
 * credential. Splitting it out means the metadata write never touches this
 * key, so it cannot carry a stale copy of it — no CAS needed here, unlike
 * ctrKey, because suspension is one-directional (false -> true only) and a
 * plain SET is already race-free for that.
 */
const suspKey = (id: string) => `ks:wa:susp:${id}`;
/**
 * The session epoch: an integer, absent meaning 0. Every session cookie
 * carries the epoch it was minted under, and only one minted under the current
 * epoch is honoured (lib/auth/guard.ts). Bumping it revokes every session.
 */
const SESSION_EPOCH = 'ks:session:epoch';

export type StoredCredential = {
  /** base64url credential id */
  id: string;
  /**
   * base64url of the COSE public key. MUST be a string: Upstash serialises to
   * JSON, and a raw Uint8Array round-trips as {"0":4,"1":167,…} — silently
   * corrupting the key and failing every subsequent assertion.
   */
  publicKey: string;
  counter: number;
  transports?: AuthenticatorTransportFuture[];
  deviceType: string;
  backedUp: boolean;
  label: string;
  createdAt: number;
  lastUsedAt: number | null;
  /** Set when the signature counter regressed — a possible cloned authenticator. */
  suspended?: boolean;
};

export type ChallengeRecord = {
  /**
   * 'diary' challenges unlock the diary only, 'diary-reg' ones add a diary
   * passkey only; 'auth' ones log into the CMS only.
   */
  kind: 'reg' | 'auth' | 'diary' | 'diary-reg';
  challenge: string;
  ip: string;
};

class RedisUnavailableError extends Error {
  constructor() {
    super('Upstash Redis is not configured — passkeys are unavailable');
    this.name = 'RedisUnavailableError';
  }
}

function db() {
  if (!redis) throw new RedisUnavailableError();
  return redis;
}

export function isRedisUnavailable(err: unknown): boolean {
  return err instanceof RedisUnavailableError;
}

async function listCredentialIds(): Promise<string[]> {
  return db().smembers(CREDS_SET);
}

export async function countCredentials(): Promise<number> {
  return db().scard(CREDS_SET);
}

/**
 * A passkey that is enrolled: its record and its place in the set. Login asks
 * here, so it accepts no passkey the device list cannot show and remove.
 */
export async function getCredential(id: string): Promise<StoredCredential | null> {
  const [record, member] = await Promise.all([
    readCredential(id),
    db().sismember(CREDS_SET, id),
  ]);
  return member === 1 ? record : null;
}

async function readCredential(id: string): Promise<StoredCredential | null> {
  const client = db();
  const [record, susp] = await Promise.all([
    client.get<StoredCredential>(credKey(id)),
    client.get<boolean>(suspKey(id)),
  ]);
  if (!record) return null;
  // suspKey is authoritative once set. Falls back to a legacy embedded
  // `suspended` field (pre-split records) when suspKey hasn't been written.
  return susp ? { ...record, suspended: true } : record;
}

export async function listCredentials(): Promise<StoredCredential[]> {
  const ids = await listCredentialIds();
  if (ids.length === 0) return [];
  const records = await Promise.all(ids.map(readCredential));
  return records.filter((c): c is StoredCredential => c !== null);
}

/**
 * Save a credential, all of it or nothing, in one atomic script.
 *
 * ARGV[4] is the epoch of the session that authorised the enrollment, empty
 * for the enroll token. A session saves only while its epoch is still the
 * current one and a passkey exists, checked here because a revocation or a
 * removal may land after the route's own checks. ARGV[2] is the whole record,
 * so cjson never touches it (see ctrKey).
 *
 * The counter key is seeded with the record and any suspension is cleared, so a
 * re-enrolled credential id never inherits a stale counter or a clone-suspect
 * flag from whatever used that id before.
 *
 * Returns 1 saved, 0 refused as a session's first credential, -1 session revoked.
 */
const SAVE_CREDENTIAL_LUA = `
if ARGV[4] ~= '' then
  if (redis.call('GET', KEYS[5]) or '0') ~= ARGV[4] then return -1 end
  if redis.call('SCARD', KEYS[2]) == 0 then return 0 end
end
redis.call('SET', KEYS[1], ARGV[2])
redis.call('SET', KEYS[3], ARGV[3])
redis.call('DEL', KEYS[4])
redis.call('SADD', KEYS[2], ARGV[1])
return 1
`;

/** `sessionEpoch`: the authorising session's epoch, or null for the enroll token. */
export async function saveCredential(
  cred: StoredCredential,
  sessionEpoch: number | null
): Promise<'saved' | 'first' | 'revoked'> {
  const result = await db().eval(
    SAVE_CREDENTIAL_LUA,
    [credKey(cred.id), CREDS_SET, ctrKey(cred.id), suspKey(cred.id), SESSION_EPOCH],
    [
      cred.id,
      JSON.stringify(cred),
      String(cred.counter),
      sessionEpoch === null ? '' : String(sessionEpoch),
    ]
  );
  if (result === 1) return 'saved';
  if (result === 0) return 'first';
  return 'revoked';
}

/**
 * Writes the record only while the passkey is still in the set, in one script:
 * a removal that lands after updateCredential's read must win. ARGV[2] is the
 * whole record, so cjson never touches it (see ctrKey).
 */
const UPDATE_CREDENTIAL_LUA = `
if redis.call('SISMEMBER', KEYS[2], ARGV[1]) == 0 then return 0 end
redis.call('SET', KEYS[1], ARGV[2])
return 1
`;

/**
 * False when the passkey is no longer enrolled, and then nothing is written.
 *
 * `suspended` is deliberately excluded from the patch type: it has its own
 * key (suspKey) and its own setter (suspendCredential) below, precisely so
 * this read-modify-write can never be the thing that carries a stale copy of
 * it back to unset. See suspKey's comment for the race this closes.
 */
export async function updateCredential(
  id: string,
  patch: Partial<Omit<StoredCredential, 'suspended'>>
): Promise<boolean> {
  const existing = await readCredential(id);
  if (!existing) return false;
  const written = await db().eval(
    UPDATE_CREDENTIAL_LUA,
    [credKey(id), CREDS_SET],
    [id, JSON.stringify({ ...existing, ...patch })]
  );
  return written === 1;
}

/**
 * Mark a credential suspended and, in the same transaction, revoke every
 * session: one of them may be the clone's. A plain SET, not a CAS: suspension only ever
 * moves false -> true, so there is nothing to compare against — unlike the
 * counter, two concurrent callers writing `true` cannot disagree. Writing to
 * suspKey instead of credKey is what keeps this safe from updateCredential's
 * read-modify-write: that path never touches this key, so it cannot clobber
 * a suspension that happened between its read and its write.
 */
export async function suspendCredential(id: string): Promise<void> {
  await db().multi().set(suspKey(id), true).incr(SESSION_EPOCH).exec();
}

/**
 * Compare-and-set the signature counter, atomically.
 *
 * WebAuthn's clone check is read-compare-write, so doing it in application code
 * races: two concurrent assertions can both read counter=5, both accept 6, and
 * both write — which is exactly the cloned-authenticator case the check exists
 * to catch. Redis runs this script atomically, so only one of the two wins.
 *
 * `seed` backfills from the credential record the first time a given credential
 * authenticates after this key existed; without it an existing credential would
 * start from zero and accept one stale counter.
 *
 * Mirrors the spec rule the library uses: a regression only counts when at least
 * one side is non-zero. Authenticators with synced passkeys (iCloud Keychain,
 * Google Password Manager) always report 0 and must never trip it.
 */
const BUMP_COUNTER_LUA = `
local cur = redis.call('GET', KEYS[1])
if cur == false then cur = ARGV[2] end
cur = tonumber(cur)
local new = tonumber(ARGV[1])
if cur == nil or new == nil then return -1 end
if (new > 0 or cur > 0) and new <= cur then return 0 end
redis.call('SET', KEYS[1], new)
return 1
`;

/**
 * The exact rule BUMP_COUNTER_LUA implements, in TypeScript so it can be tested.
 * The Lua is the atomic implementation; this is the specification.
 * `tests/counter.test.ts` locks the table, and `tests/integration/redis-cas.test.ts`
 * runs the Lua against a real Redis over the same table.
 */
export function counterAdvances(current: number, next: number): boolean {
  if ((next > 0 || current > 0) && next <= current) return false;
  return true;
}

export type CounterBump = 'ok' | 'regressed' | 'error';

export async function bumpCounter(
  id: string,
  newCounter: number,
  seed: number
): Promise<CounterBump> {
  let result: unknown;
  try {
    result = await db().eval(
      BUMP_COUNTER_LUA,
      [ctrKey(id)],
      [String(newCounter), String(seed)]
    );
  } catch (err) {
    if (isRedisUnavailable(err)) throw err;
    console.error('[webauthn] counter CAS failed:', err);
    return 'error';
  }
  if (result === 1) return 'ok';
  if (result === 0) return 'regressed';
  // -1 means a non-numeric counter reached Redis. Refuse rather than guess:
  // the caller turns this into a retryable 401, not a suspension.
  console.error('[webauthn] counter CAS returned', result, 'for', id);
  return 'error';
}

/**
 * Remove a credential unless it is the last one, in one atomic script.
 *
 * The last-credential rule cannot be a check followed by a delete: two
 * concurrent deletes of different ids both pass the check and empty the set.
 * Removing first and re-adding on refusal leaves the set briefly empty, and an
 * empty set is exactly what enrollment reads as "no passkeys yet". Redis runs
 * this script atomically, so no reader ever sees the set without the id unless
 * the removal really happened.
 *
 * A removal also bumps the session epoch in the same script, revoking every
 * session, including any minted with the removed passkey. Done separately, a
 * failure between the two would leave a removed device's session alive.
 *
 * Returns 1 removed, 0 refused as the last credential, -1 not in the set.
 */
const REMOVE_CREDENTIAL_LUA = `
if redis.call('SISMEMBER', KEYS[1], ARGV[1]) == 0 then return -1 end
if ARGV[2] ~= '1' and redis.call('SCARD', KEYS[1]) <= 1 then return 0 end
redis.call('SREM', KEYS[1], ARGV[1])
redis.call('DEL', KEYS[2], KEYS[3], KEYS[4])
redis.call('INCR', KEYS[5])
return 1
`;

export async function removeCredential(
  id: string,
  allowLast: boolean
): Promise<'removed' | 'last' | 'missing'> {
  const result = await db().eval(
    REMOVE_CREDENTIAL_LUA,
    [CREDS_SET, credKey(id), ctrKey(id), suspKey(id), SESSION_EPOCH],
    [id, allowLast ? '1' : '0']
  );
  if (result === 1) return 'removed';
  if (result === 0) return 'last';
  return 'missing';
}

/** The current session epoch. Throws on anything but a non-negative integer. */
export async function getSessionEpoch(): Promise<number> {
  const raw = await db().get<number | string>(SESSION_EPOCH);
  const epoch = raw === null ? 0 : Number(raw);
  if (!Number.isSafeInteger(epoch) || epoch < 0) {
    throw new Error('session epoch is not a non-negative integer');
  }
  return epoch;
}

/** Revokes every outstanding session. */
export async function revokeSessions(): Promise<void> {
  await db().incr(SESSION_EPOCH);
}

export async function putChallenge(
  nonce: string,
  record: ChallengeRecord
): Promise<void> {
  await db().set(chalKey(nonce), record, { ex: CHALLENGE_TTL_SEC });
}

/**
 * Atomic read-and-delete. Single-use by construction, so a replayed assertion
 * finds no challenge. A non-atomic get-then-del would race.
 */
export async function burnChallenge(nonce: string): Promise<ChallengeRecord | null> {
  return db().getdel<ChallengeRecord>(chalKey(nonce));
}

export function newNonce(): string {
  return crypto.randomUUID().replace(/-/g, '');
}
