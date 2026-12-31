/**
 * The diary's own passkeys (docs/diary.md, "Passkeys"), apart from the CMS's
 * in every way: their relying party is the diary host, they live in their own
 * keys, and the CMS store (lib/webauthn/store.ts) is never consulted for them.
 * Node runtime only.
 *
 * Keys:
 *   diary:creds        hash    credential id → its record (diaryCredentialRecordSchema)
 *   diary:cred-state   hash    `c:<id>` signature counter, `u:<id>` last use ms,
 *                              `s:<id>` set once the counter regressed
 *   diary:cred-cids    hash    credential hash → id, for each passkey that is
 *                              neither removed nor suspended: what every diary
 *                              session (it carries the hash) is checked against
 *   diary:setup:<hash> string  a one-time setup code's expiry, 10 minutes, and
 *                              the CMS session epoch it was minted under
 *
 * The counter, last use and suspension live beside the record, not in it, for
 * the reason lib/webauthn/store.ts gives: the scripts below change them
 * atomically without decoding the record's JSON.
 */

import { createHash, randomBytes } from 'node:crypto';
import { verifyAuthenticationResponse } from '@simplewebauthn/server';
import type { z } from 'zod';
import { b64UrlToBytes } from '@/lib/auth/session';
import { credentialHash } from '@/lib/diary/crypto.mjs';
import { DiaryDataError } from '@/lib/diary/store';
import { redis } from '@/lib/redis';
import {
  DIARY_PASSKEYS_MAX,
  diaryCredentialRecordSchema,
  diarySetupRecordSchema,
  type AuthenticationResponseInput,
} from '@/lib/validation';
import { ASSERTION_FAILED } from '@/lib/webauthn/assertion';
import type { RelyingParty } from '@/lib/webauthn/config';
import { getSessionEpoch } from '@/lib/webauthn/store';

const CREDS = 'diary:creds';
const CIDS = 'diary:cred-cids';
const STATE = 'diary:cred-state';
/** lib/diary/store.ts's passkey wraps, keyed by credential hash. */
const KEYS = 'diary:keys';
/**
 * lib/diary/store.ts's keys whose existence means the diary is created (the
 * same four INIT_LUA and diaryCreated() check).
 */
const CREATED = ['diary:recovery', 'diary:keys', 'diary:timeline', 'diary:manage'];
const setupKey = (hash: string) => `diary:setup:${hash}`;

/** How long a setup code works. */
export const SETUP_TTL_SEC = 10 * 60;

/**
 * How recent the passkey unlock must be to add or remove a passkey, as for
 * connecting an agent: a session kept alive by refreshes is not enough.
 */
export const FRESH_UNLOCK_SEC = 5 * 60;

export type DiaryCredentialRecord = z.output<typeof diaryCredentialRecordSchema>;
export type DiaryCredential = DiaryCredentialRecord & {
  lastUsedAt: number | null;
  suspended: boolean;
};

function db() {
  if (!redis) {
    throw new Error('Upstash Redis is not configured — the diary is unavailable');
  }
  return redis;
}

/** Upstash parses stored JSON on read; a string that is not JSON fails the schema. */
function record(id: string, value: unknown): DiaryCredentialRecord | null {
  let raw = value;
  if (typeof value === 'string') {
    try {
      raw = JSON.parse(value);
    } catch {
      raw = undefined;
    }
  }
  const result = diaryCredentialRecordSchema.safeParse(raw);
  return result.success && result.data.id === id ? result.data : null;
}

const stateOf = (
  rec: DiaryCredentialRecord,
  state: Record<string, unknown> | null
): DiaryCredential => {
  const used = state?.[`u:${rec.id}`];
  return {
    ...rec,
    counter: Number(state?.[`c:${rec.id}`] ?? rec.counter),
    lastUsedAt: used == null ? null : Number(used),
    suspended: state?.[`s:${rec.id}`] != null,
  };
};

/** One passkey; a malformed record throws, so an unlock never trusts it. */
export async function getDiaryCredential(id: string): Promise<DiaryCredential | null> {
  const [value, state] = await Promise.all([
    db().hget(CREDS, id),
    db().hmget<Record<string, unknown>>(STATE, `c:${id}`, `u:${id}`, `s:${id}`),
  ]);
  if (value == null) return null;
  const rec = record(id, value);
  if (!rec) throw new DiaryDataError(`passkey ${id}`);
  return stateOf(rec, state);
}

/** Every diary passkey, oldest first; a malformed record is left out. */
export async function listDiaryCredentials(): Promise<DiaryCredential[]> {
  const [all, state] = await Promise.all([db().hgetall(CREDS), db().hgetall(STATE)]);
  return Object.entries(all ?? {})
    .flatMap(([id, value]) => {
      const rec = record(id, value);
      return rec ? [stateOf(rec, state)] : [];
    })
    .sort((a, b) => a.createdAt - b.createdAt);
}

export async function hasDiaryCredentials(): Promise<boolean> {
  return (await db().exists(CREDS)) > 0;
}

/**
 * Whether the passkey with credential hash `cid` may still be used: neither
 * removed nor suspended. Every diary session is checked against it.
 */
export async function diaryCredentialLive(cid: string): Promise<boolean> {
  return (await db().hexists(CIDS, cid)) === 1;
}

/** The credential hashes among `cids` that have a wrap of the data key. */
export async function linkedHashes(cids: string[]): Promise<Set<string>> {
  if (cids.length === 0) return new Set();
  const wraps = (await db().hmget<Record<string, unknown>>(KEYS, ...cids)) ?? {};
  return new Set(cids.filter((cid) => wraps[cid] != null));
}

/**
 * Saves a passkey under its id, never over another: -1 refused because
 * `first` (a setup code's passkey) was asked and the diary is already
 * created (any of KEYS[4..7] exists), -2 at the limit, 0 id taken, 1 saved
 * with its counter seeded, any old state cleared and its credential hash
 * current.
 *
 * A setup code's passkey replaces every passkey made before the diary
 * exists: so there is only ever one, a first passkey that could not create
 * the diary is not a dead end, and a second CMS-session holder can neither
 * plant a passkey that outlives creation nor fill the slots. The replaced
 * passkeys open nothing yet, and their sessions end with their hashes.
 */
export const SAVE_CREDENTIAL_LUA = `
if ARGV[4] == '1' then
  if redis.call('EXISTS', KEYS[4], KEYS[5], KEYS[6], KEYS[7]) > 0 then return -1 end
  redis.call('DEL', KEYS[1], KEYS[2], KEYS[3])
end
if redis.call('HLEN', KEYS[1]) >= tonumber(ARGV[5]) then return -2 end
if redis.call('HSETNX', KEYS[1], ARGV[1], ARGV[2]) == 0 then return 0 end
redis.call('HDEL', KEYS[2], 'u:' .. ARGV[1], 's:' .. ARGV[1])
redis.call('HSET', KEYS[2], 'c:' .. ARGV[1], ARGV[3])
redis.call('HSET', KEYS[3], ARGV[6], ARGV[1])
return 1
`;

export async function saveDiaryCredential(
  rec: DiaryCredentialRecord,
  { first }: { first: boolean }
): Promise<'saved' | 'exists' | 'diary-exists' | 'full'> {
  const result = await db().eval(
    SAVE_CREDENTIAL_LUA,
    [CREDS, STATE, CIDS, ...CREATED],
    [
      rec.id,
      JSON.stringify(rec),
      String(rec.counter),
      first ? '1' : '0',
      String(DIARY_PASSKEYS_MAX),
      await credentialHash(rec.id),
    ]
  );
  if (result === 1) return 'saved';
  if (result === 0) return 'exists';
  if (result === -1) return 'diary-exists';
  return 'full';
}

/**
 * Records a verified use: the signature counter must advance, by the rule
 * lib/webauthn/store.ts counterAdvances() states (zero on both sides is fine:
 * synced passkeys always report 0). A regression suspends the passkey and
 * takes its credential hash (ARGV[4]) out of the current ones, which ends
 * every session it opened. 1 advanced, 0 regressed (now suspended),
 * -1 non-numeric, -2 no such passkey, -3 already suspended.
 */
export const USE_CREDENTIAL_LUA = `
if redis.call('HEXISTS', KEYS[1], ARGV[1]) == 0 then return -2 end
if redis.call('HEXISTS', KEYS[2], 's:' .. ARGV[1]) == 1 then return -3 end
local cur = tonumber(redis.call('HGET', KEYS[2], 'c:' .. ARGV[1]))
local new = tonumber(ARGV[2])
if cur == nil or new == nil then return -1 end
if (new > 0 or cur > 0) and new <= cur then
  redis.call('HSET', KEYS[2], 's:' .. ARGV[1], '1')
  redis.call('HDEL', KEYS[3], ARGV[4])
  return 0
end
redis.call('HSET', KEYS[2], 'c:' .. ARGV[1], ARGV[2], 'u:' .. ARGV[1], ARGV[3])
return 1
`;

/**
 * Removes a passkey, its state, its credential hash (ending its sessions) and
 * its wrap of the data key, unless it is current and its wrap is the last one
 * a current passkey holds: then nobody could open the diary but the recovery
 * key. Only wraps of other current passkeys count, read from diary:cred-cids
 * inside the script: not a wrap no passkey owns, nor a suspended passkey's.
 * 1 removed, 0 refused as the last linked, -1 no such passkey.
 */
export const REMOVE_CREDENTIAL_LUA = `
if redis.call('HEXISTS', KEYS[1], ARGV[1]) == 0 then return -1 end
if redis.call('HEXISTS', KEYS[3], ARGV[2]) == 1 and redis.call('HEXISTS', KEYS[4], ARGV[2]) == 1 then
  local others = 0
  for _, cid in ipairs(redis.call('HKEYS', KEYS[4])) do
    if cid ~= ARGV[2] and redis.call('HEXISTS', KEYS[3], cid) == 1 then others = others + 1 end
  end
  if others == 0 then return 0 end
end
redis.call('HDEL', KEYS[1], ARGV[1])
redis.call('HDEL', KEYS[2], 'c:' .. ARGV[1], 'u:' .. ARGV[1], 's:' .. ARGV[1])
redis.call('HDEL', KEYS[3], ARGV[2])
redis.call('HDEL', KEYS[4], ARGV[2])
return 1
`;

export async function removeDiaryCredential(
  id: string
): Promise<'removed' | 'last' | 'missing'> {
  const result = await db().eval(
    REMOVE_CREDENTIAL_LUA,
    [CREDS, STATE, KEYS, CIDS],
    [id, await credentialHash(id)]
  );
  if (result === 1) return 'removed';
  if (result === 0) return 'last';
  return 'missing';
}

export type DiaryAssertionResult =
  { ok: true; credentialId: string } | { ok: false; status: 401 | 403; error: string };

/**
 * Verifies an assertion against a diary passkey: signature, user
 * verification, rpID and origin (the diary's only), then the counter. Mirrors
 * lib/webauthn/assertion.ts, with the diary's own store.
 */
export async function verifyDiaryAssertion({
  response,
  expectedChallenge,
  rp,
}: {
  response: AuthenticationResponseInput;
  expectedChallenge: string;
  rp: RelyingParty;
}): Promise<DiaryAssertionResult> {
  const failed = (status: 401 | 403 = 401, error = ASSERTION_FAILED) =>
    ({ ok: false, status, error }) as const;

  const cred = await getDiaryCredential(response.id);
  if (!cred || cred.suspended) return failed();

  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge,
      expectedOrigin: rp.origins,
      expectedRPID: rp.rpID,
      requireUserVerification: true,
      // 0, not cred.counter: the library would compare before it checks the
      // signature (lib/webauthn/assertion.ts). The script below compares after.
      credential: {
        id: cred.id,
        publicKey: b64UrlToBytes(cred.publicKey),
        counter: 0,
        transports: cred.transports,
      },
    });
  } catch {
    return failed();
  }
  if (!verification.verified) return failed();

  const result = await db().eval(
    USE_CREDENTIAL_LUA,
    [CREDS, STATE, CIDS],
    [
      cred.id,
      String(verification.authenticationInfo.newCounter),
      String(Date.now()),
      await credentialHash(cred.id),
    ]
  );
  if (result === 1) return { ok: true, credentialId: cred.id };
  if (result === 0) return failed(403, 'credential suspended');
  return failed();
}

// --- the first passkey's setup code ---------------------------------------------

/** 32 random bytes, base64url: what the CMS hands to the diary in a URL fragment. */
export const newSetupCode = () => randomBytes(32).toString('base64url');

/** Only its SHA-256 is stored, so a database copy holds no usable code. */
export const setupCodeHash = (code: string) =>
  createHash('sha256').update(code).digest('base64url');

/**
 * Stores a code for SETUP_TTL_SEC, minted by a CMS session of epoch `ep`. The
 * record carries its own expiry too, so a code is refused on time even if the
 * key outlives its TTL.
 */
export async function putSetupCode(code: string, ep: number): Promise<void> {
  const exp = Date.now() + SETUP_TTL_SEC * 1000;
  await db().set(setupKey(setupCodeHash(code)), { exp, ep }, { ex: SETUP_TTL_SEC });
}

/** Unexpired, and the CMS sessions have not been revoked since it was minted. */
async function current(value: unknown): Promise<boolean> {
  const parsed = diarySetupRecordSchema.safeParse(value);
  return (
    parsed.success &&
    parsed.data.exp > Date.now() &&
    parsed.data.ep === (await getSessionEpoch())
  );
}

/** Whether the code exists and still works; it stays usable. */
export async function setupCodeValid(code: string): Promise<boolean> {
  return current(await db().get(setupKey(setupCodeHash(code))));
}

/** Uses the code up, atomically: true only for the one caller that found it current. */
export async function burnSetupCode(code: string): Promise<boolean> {
  return current(await db().getdel(setupKey(setupCodeHash(code))));
}
