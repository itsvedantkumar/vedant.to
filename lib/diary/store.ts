/**
 * Redis persistence for the diary. Owns every `diary:*` key string — nothing
 * else in the codebase should build one. Node runtime only.
 *
 * Every value is ciphertext or metadata about ciphertext (docs/diary.md):
 *
 *   diary:recovery    string  the data key wrapped to the recovery public key
 *   diary:keys        hash    credential hash → the data key wrapped for that passkey
 *   diary:entries     hash    entry id → { v: 1, iv, ct, a: instant ms }
 *   diary:timeline    zset    entry id, scored by its instant
 *   diary:bytes       string  ciphertext bytes the entries hold, for the size cap
 *   diary:agents      hash    agent id → { v, hash, wrap, label, tz, at }
 *   diary:agent-used  hash    agent id → last use ms
 *   diary:agent-kept  hash    agent id → when the owner last kept it (ms), which
 *                             restarts its idle expiry (lib/diary/agent.ts)
 *   diary:manage      string  SHA-256 of the manage proof (lib/diary/crypto.mjs),
 *                             which the page sends to change or delete anything
 *   diary:photos       hash  id of a photo, audio file or video part → { v: 1,
 *                             e: entry id | null, b: stored bytes, t: type,
 *                             w, h (0 for audio and video parts), at: upload
 *                             ms, k: "v" on a video part only }; the bytes are
 *                             the R2 object diary/photos/<id>
 *                             (lib/diary/photos.ts). The photo-* keys below
 *                             hold audio files and video parts too.
 *   diary:photo-pending zset photo ids uploaded and not yet attached, by upload ms
 *   diary:photo-trash  zset  photo ids whose entry was deleted, by deletion ms
 *   diary:photo-bytes  string bytes of photos pending or attached, for the cap
 *   diary:photo-trash-bytes string bytes of trashed photos, until purged
 *   diary:photo-budget:<agent id> zset what one connection stored in the
 *                             last 24 hours, "<photo id>:<bytes>" by upload ms
 *   diary:entry-photos hash  entry id → its photo ids, space separated, so
 *                             deleting an entry finds its photos without its key
 *
 * lib/diary/credentials.ts keeps the diary's passkeys in its own keys; INIT_LUA,
 * LINK_LUA and ADD_AGENT_LUA read its diary:cred-cids (credential hash → id of
 * each current passkey).
 *
 * The server stores when each entry is dated and how long it is, never its
 * text. An agent's request carries the secret that unwraps the data key, so
 * the server reads and seals for that request alone (lib/diary/agent.ts).
 */

import { z } from 'zod';
import { redis } from '@/lib/redis';
import {
  DIARY_AGENTS_MAX,
  diaryAgentRecordSchema,
  diaryKeyWrapSchema,
  diaryRecoverySchema,
  diaryPhotoRecordSchema,
  diaryStoredEntrySchema,
} from '@/lib/validation';
import type { KeyWrap, RecoveryRecord, Sealed } from '@/lib/diary/crypto.mjs';

const RECOVERY = 'diary:recovery';
const KEYS = 'diary:keys';
const ENTRIES = 'diary:entries';
const TIMELINE = 'diary:timeline';
const BYTES = 'diary:bytes';
const AGENTS = 'diary:agents';
const AGENT_USED = 'diary:agent-used';
const AGENT_KEPT = 'diary:agent-kept';
const MANAGE = 'diary:manage';
/** lib/diary/credentials.ts's current passkeys, by credential hash. */
const CRED_CIDS = 'diary:cred-cids';
const PHOTOS = 'diary:photos';
const PHOTO_PENDING = 'diary:photo-pending';
const PHOTO_TRASH = 'diary:photo-trash';
const PHOTO_BYTES = 'diary:photo-bytes';
const PHOTO_TRASH_BYTES = 'diary:photo-trash-bytes';
const ENTRY_PHOTOS = 'diary:entry-photos';
const photoBudget = (agent: string) => `diary:photo-budget:${agent}`;

/** Entries the diary holds at most: a bound on what a leaked link can pile up. */
export const DIARY_ENTRIES_MAX = 100_000;
/**
 * Ciphertext bytes the entries may hold together. The same Redis holds the
 * CMS login and every rate limit, so a leaked link must not be able to fill
 * it; years of daily writing take a few megabytes.
 */
export const DIARY_BYTES_MAX = 64 * 1024 * 1024;
/**
 * Encrypted bytes of photos, audio files and video parts the diary may hold
 * in R2 together, pending or attached: about two years of five 1080p minutes a
 * day, at most about $1.80 a month in R2, not an unbounded bill for a leaked
 * link. Trashed files do not count, so deleting junk frees room at once.
 */
export const DIARY_PHOTO_BYTES_MAX = 100 * 1024 ** 3;
/**
 * Encrypted bytes of photos, audio files and video parts one uploader (a
 * connection, or the owner) may store in any 24 hours.
 */
export const PHOTO_AGENT_BYTES_PER_DAY = 1024 ** 3;
/**
 * The uploader the owner's own page stores files as (its budget is
 * diary:photo-budget:owner). Agent ids are 16 characters, so none is this.
 */
export const OWNER_UPLOADER = 'owner';
const DAY_MS = 86_400_000;
/** Days without use or a keep after which a link stops working for good. */
export const AGENT_IDLE_DAYS = 90;
const AGENT_IDLE_MS = AGENT_IDLE_DAYS * DAY_MS;

/** When a connection expires: AGENT_IDLE_DAYS after it was last used, kept or made. */
export function agentExpiresAt(a: {
  at: number;
  used: number | null;
  kept: number | null;
}): number {
  return Math.max(a.at, a.used ?? 0, a.kept ?? 0) + AGENT_IDLE_MS;
}

/** How long an uploaded photo or audio file waits for an entry before it is purged. */
export const PHOTO_PENDING_MS = 3_600_000;
/**
 * How long a deleted entry's photos and audio files stay, so a backup from
 * before can restore them.
 */
export const PHOTO_TRASH_MS = 30 * DAY_MS;
/**
 * How much longer than PHOTO_PENDING_MS a pending photo or audio file waits
 * to be purged: past its claim window by more than clocks on two servers may
 * differ, so no entry can claim a file whose bytes are being deleted.
 */
const PURGE_SLACK_MS = 5 * 60_000;
export type PhotoRecord = z.output<typeof diaryPhotoRecordSchema>;
export type ListedPhoto = { id: string } & PhotoRecord;

export type StoredEntry = z.output<typeof diaryStoredEntrySchema>;
/** A stored entry as served; one whose stored value is malformed is left out. */
export type ListedEntry = { id: string } & StoredEntry;
export type AgentRecord = z.output<typeof diaryAgentRecordSchema>;
export type ListedAgent = {
  id: string;
  used: number | null;
  kept: number | null;
} & AgentRecord;

/** A stored value failed its schema: never served, never overwritten blind. */
export class DiaryDataError extends Error {
  constructor(what: string) {
    super(`diary data malformed: ${what}`);
    this.name = 'DiaryDataError';
  }
}

function db() {
  if (!redis) {
    throw new Error('Upstash Redis is not configured — the diary is unavailable');
  }
  return redis;
}

/**
 * Upstash parses stored JSON for us on read; a value that was stored as a
 * string comes back as one. Either way the schema decides.
 */
function parse<S extends z.ZodType>(
  schema: S,
  value: unknown,
  what: string
): z.output<S> {
  const raw = typeof value === 'string' ? safeJson(value) : value;
  const result = schema.safeParse(raw);
  if (!result.success) throw new DiaryDataError(what);
  return result.data;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Creates the diary: the recovery record, the first passkey's wrap and the
 * manage proof's hash, in one script, only if no diary exists and the
 * unlocking passkey is still current (a setup code may have replaced it since
 * its session was checked). The first unlock wins; a later init can never
 * replace the data key everything is encrypted under, nor the proof hash,
 * even if the recovery record alone went missing while wraps, entries or the
 * hash remain. 1 created, 0 exists, -1 that passkey is gone.
 */
export const INIT_LUA = `
if redis.call('EXISTS', KEYS[1], KEYS[2], KEYS[3], KEYS[4]) > 0 then return 0 end
if redis.call('HEXISTS', KEYS[5], ARGV[1]) == 0 then return -1 end
redis.call('SET', KEYS[1], ARGV[3])
redis.call('HSETNX', KEYS[2], ARGV[1], ARGV[2])
redis.call('SET', KEYS[4], ARGV[4])
return 1
`;

/**
 * Adds a passkey's wrap, never replacing one, and only for a passkey that is
 * still current (not removed or suspended since its session was checked):
 * -2 no such passkey, -1 no diary, 0 exists, 1 added.
 */
export const LINK_LUA = `
if redis.call('EXISTS', KEYS[1]) == 0 then return -1 end
if redis.call('HEXISTS', KEYS[3], ARGV[1]) == 0 then return -2 end
return redis.call('HSETNX', KEYS[2], ARGV[1], ARGV[2])
`;

/**
 * Adds an entry under a fresh id: -1 no diary, -2 full, -3 no free instant,
 * -4 a photo is not pending (unknown, expired, or claimed), -5 the connection
 * it is written for (ARGV[8], empty for the owner's own) was turned off,
 * 0 id taken, 1 added. Instants are unique so the timeline pages exactly by
 * them: when another entry has this instant (two entries "at 7:30 pm"), the
 * entry takes the first free millisecond within ARGV[6] after it; its sealed
 * text and displayed time are unchanged. ARGV[2] is the stored JSON without
 * its closing brace; the script appends the instant it chose. ARGV[9..] are
 * photo ids, each pending since ARGV[7] or later: they are claimed for the
 * entry (their record's `e` set, out of the pending set, listed under the
 * entry). The hash, the timeline, the byte count and the photos change
 * together or not at all. A pending record is written by addPendingPhoto
 * alone, so it always starts `{"v":1,"e":null`.
 */
export const ADD_ENTRY_LUA = `
if redis.call('EXISTS', KEYS[1]) == 0 then return -1 end
if ARGV[8] ~= '' and redis.call('HEXISTS', KEYS[8], ARGV[8]) == 0 then return -5 end
if redis.call('ZCARD', KEYS[3]) >= tonumber(ARGV[4]) then return -2 end
if tonumber(redis.call('GET', KEYS[4]) or '0') + #ARGV[2] > tonumber(ARGV[5]) then return -2 end
if redis.call('HEXISTS', KEYS[2], ARGV[1]) == 1 then return 0 end
local want = tonumber(ARGV[3])
local at = want
local taken = redis.call('ZRANGEBYSCORE', KEYS[3], want, want + tonumber(ARGV[6]), 'WITHSCORES')
for i = 2, #taken, 2 do
  local score = tonumber(taken[i])
  if score > at then break end
  if score == at then at = at + 1 end
end
if at > want + tonumber(ARGV[6]) then return -3 end
local pending = '{"v":1,"e":null'
local photos = {}
local seen = {}
for i = 9, #ARGV do
  if seen[ARGV[i]] then return -4 end
  seen[ARGV[i]] = true
  local since = redis.call('ZSCORE', KEYS[6], ARGV[i])
  if not since or tonumber(since) < tonumber(ARGV[7]) then return -4 end
  local record = redis.call('HGET', KEYS[5], ARGV[i])
  if not record or string.sub(record, 1, #pending) ~= pending then return -4 end
  photos[#photos + 1] = record
end
local value = ARGV[2] .. ',"a":' .. string.format('%.0f', at) .. '}'
redis.call('HSET', KEYS[2], ARGV[1], value)
redis.call('ZADD', KEYS[3], at, ARGV[1])
redis.call('INCRBY', KEYS[4], #value)
for i, record in ipairs(photos) do
  local id = ARGV[i + 8]
  redis.call('HSET', KEYS[5], id, '{"v":1,"e":"' .. ARGV[1] .. '"' .. string.sub(record, #pending + 1))
  redis.call('ZREM', KEYS[6], id)
end
if #photos > 0 then
  redis.call('HSET', KEYS[7], ARGV[1], table.concat(ARGV, ' ', 9))
end
return 1
`;

/** How far (ms) an entry's instant may move to make room for another at the same instant. */
const NUDGE_MAX = 1000;

/**
 * Removes an entry from all three keys and moves its photos to the trash,
 * scored ARGV[2], their bytes from the cap's count to the trash's (records
 * and R2 objects stay until purged): 1 removed, 0 there was none.
 */
export const DELETE_ENTRY_LUA = `
local value = redis.call('HGET', KEYS[1], ARGV[1])
redis.call('ZREM', KEYS[2], ARGV[1])
if not value then return 0 end
redis.call('HDEL', KEYS[1], ARGV[1])
redis.call('DECRBY', KEYS[3], #value)
local photos = redis.call('HGET', KEYS[4], ARGV[1])
if photos then
  for id in string.gmatch(photos, '%S+') do
    redis.call('ZADD', KEYS[5], ARGV[2], id)
    local record = redis.call('HGET', KEYS[6], id)
    local bytes = record and tonumber(string.match(record, '"b":(%d+)'))
    if bytes then
      redis.call('DECRBY', KEYS[7], bytes)
      redis.call('INCRBY', KEYS[8], bytes)
    end
  end
  redis.call('HDEL', KEYS[4], ARGV[1])
end
return 1
`;

/**
 * Stores an uploaded photo's record as pending: -1 no diary, -2 the diary's
 * photo cap would be passed, -3 the connection's daily budget would be,
 * -4 the connection (ARGV[9], empty for the owner) was turned off,
 * 0 id taken, 1 added. ARGV[2] is the record JSON (`e` null), ARGV[3] the
 * upload ms, ARGV[4] its stored bytes. KEYS[5] is the connection's budget:
 * "<id>:<bytes>" members by upload ms; those at or before ARGV[7] have left
 * the 24-hour window, and the key expires ARGV[8] ms after the last upload.
 */
export const ADD_PHOTO_LUA = `
if redis.call('EXISTS', KEYS[1]) == 0 then return -1 end
if ARGV[9] ~= '' and redis.call('HEXISTS', KEYS[6], ARGV[9]) == 0 then return -4 end
local bytes = tonumber(ARGV[4])
if tonumber(redis.call('GET', KEYS[4]) or '0') + bytes > tonumber(ARGV[5]) then return -2 end
redis.call('ZREMRANGEBYSCORE', KEYS[5], '-inf', ARGV[7])
local used = 0
for _, spent in ipairs(redis.call('ZRANGE', KEYS[5], 0, -1)) do
  used = used + tonumber(string.match(spent, ':(%d+)$'))
end
if used + bytes > tonumber(ARGV[6]) then return -3 end
if redis.call('HSETNX', KEYS[2], ARGV[1], ARGV[2]) == 0 then return 0 end
redis.call('ZADD', KEYS[3], ARGV[3], ARGV[1])
redis.call('INCRBY', KEYS[4], bytes)
redis.call('ZADD', KEYS[5], ARGV[3], ARGV[1] .. ':' .. ARGV[4])
redis.call('PEXPIRE', KEYS[5], ARGV[8])
return 1
`;

/**
 * Undoes ADD_PHOTO_LUA for a photo or audio file whose bytes never reached
 * R2, or that an entry was refused with: only while its record is still
 * pending (starts `{"v":1,"e":null`) and its id is in the pending set, it
 * forgets the record and the pending member, takes its bytes off the cap's
 * count and its "<id>:<bytes>" member out of the connection's budget
 * (KEYS[4]). Only the connection that uploaded it can drop it: that member
 * must be in its budget (a pending file is under an hour old, well inside
 * the budget's 24 hours). 1 dropped, 0 not pending (unknown, claimed,
 * trashed or purged) or another connection's.
 */
export const DROP_PHOTO_LUA = `
local pending = '{"v":1,"e":null'
local record = redis.call('HGET', KEYS[1], ARGV[1])
if not record or string.sub(record, 1, #pending) ~= pending then return 0 end
if not redis.call('ZSCORE', KEYS[2], ARGV[1]) then return 0 end
local bytes = string.match(record, '"b":(%d+)')
if not bytes or redis.call('ZREM', KEYS[4], ARGV[1] .. ':' .. bytes) == 0 then return 0 end
redis.call('HDEL', KEYS[1], ARGV[1])
redis.call('ZREM', KEYS[2], ARGV[1])
redis.call('DECRBY', KEYS[3], bytes)
return 1
`;

/**
 * Forgets the photos ARGV[3..] that are still stale: pending since before
 * ARGV[1] (their bytes leave the cap's count), or trashed before ARGV[2]
 * (theirs leave the trash's). A photo an entry claimed meanwhile is left
 * alone. Returns how many were forgotten; their R2 objects are deleted
 * before this runs.
 */
export const PURGE_PHOTOS_LUA = `
local n = 0
for i = 3, #ARGV do
  local id = ARGV[i]
  local pending = redis.call('ZSCORE', KEYS[2], id)
  local trashed = redis.call('ZSCORE', KEYS[3], id)
  local stalePending = pending and tonumber(pending) < tonumber(ARGV[1])
  if stalePending or (trashed and tonumber(trashed) < tonumber(ARGV[2])) then
    local record = redis.call('HGET', KEYS[1], id)
    if record then
      local bytes = tonumber(string.match(record, '"b":(%d+)'))
      if bytes then redis.call('DECRBY', stalePending and KEYS[4] or KEYS[5], bytes) end
      redis.call('HDEL', KEYS[1], id)
    end
    redis.call('ZREM', KEYS[2], id)
    redis.call('ZREM', KEYS[3], id)
    n = n + 1
  end
end
return n
`;

/**
 * Adds an agent connection, only for a passkey (ARGV[4]) that is still
 * current, as LINK_LUA does: -3 no such passkey, -1 no diary, -2 at the
 * limit, 0 id taken, 1 added.
 */
export const ADD_AGENT_LUA = `
if redis.call('EXISTS', KEYS[1]) == 0 then return -1 end
if redis.call('HEXISTS', KEYS[3], ARGV[4]) == 0 then return -3 end
if redis.call('HLEN', KEYS[2]) >= tonumber(ARGV[3]) then return -2 end
return redis.call('HSETNX', KEYS[2], ARGV[1], ARGV[2])
`;

/**
 * Lua, shared by the agent scripts below: when connection ARGV[1] was last
 * active (made at ARGV[3], used in KEYS[2], kept in KEYS[3]), and how to
 * remove it from all three keys. ARGV[2] is the idle cutoff: last active
 * before it means expired.
 */
const AGENT_ACTIVITY_LUA = `
local function lastActive()
  local used = tonumber(redis.call('HGET', KEYS[2], ARGV[1]) or '0') or 0
  local kept = tonumber(redis.call('HGET', KEYS[3], ARGV[1]) or '0') or 0
  return math.max(tonumber(ARGV[3]), used, kept)
end
local function remove()
  local removed = redis.call('HDEL', KEYS[1], ARGV[1])
  redis.call('HDEL', KEYS[2], ARGV[1])
  redis.call('HDEL', KEYS[3], ARGV[1])
  return removed
end
`;

/**
 * Marks a connection kept at ARGV[4], deciding expiry in the same script so
 * a link another request is expiring is never answered as kept: 0 no such
 * connection, -1 it was already idle past ARGV[2] (it is removed, not
 * revived), else the new last-active ms.
 */
export const KEEP_AGENT_LUA = `${AGENT_ACTIVITY_LUA}
if redis.call('HEXISTS', KEYS[1], ARGV[1]) == 0 then return 0 end
local last = lastActive()
if last < tonumber(ARGV[2]) then
  remove()
  return -1
end
redis.call('HSET', KEYS[3], ARGV[1], ARGV[4])
return math.max(last, tonumber(ARGV[4]))
`;

/**
 * Removes a connection from all three keys: 1 removed, 0 there was none.
 * With ARGV[2] (and its made-at ARGV[3]), only while it is still idle past
 * that cutoff: -1 when a use or keep a moment ago saved it.
 */
export const REMOVE_AGENT_LUA = `${AGENT_ACTIVITY_LUA}
if redis.call('HEXISTS', KEYS[1], ARGV[1]) == 0 then return 0 end
if ARGV[2] and lastActive() >= tonumber(ARGV[2]) then return -1 end
return remove()
`;

/**
 * The values of fields ARGV[2..] of a hash, in their order, false for one it
 * lacks. Stops before the value that would take the reply past ARGV[1] bytes
 * (the first value always fits), so a caller reads on from the reply's length.
 */
export const READ_FIELDS_LUA = `
local out = {}
local bytes = 0
for i = 2, #ARGV do
  local value = redis.call('HGET', KEYS[1], ARGV[i])
  if value then
    bytes = bytes + #value
    if bytes > tonumber(ARGV[1]) and bytes > #value then break end
  end
  out[i - 1] = value
end
return out
`;

export async function getRecovery(): Promise<RecoveryRecord | null> {
  const value = await db().get(RECOVERY);
  return value === null ? null : parse(diaryRecoverySchema, value, 'recovery');
}

export async function getKeyWrap(cid: string): Promise<KeyWrap | null> {
  const value = await db().hget(KEYS, cid);
  return value === null ? null : parse(diaryKeyWrapSchema, value, 'key wrap');
}

/** SHA-256 of the manage proof (base64url), or null before the diary exists. */
export async function getManageHash(): Promise<string | null> {
  const value = await db().get(MANAGE);
  return typeof value === 'string' ? value : null;
}

/**
 * Whether the diary is created, by the same rule INIT_LUA refuses on: any of
 * its recovery record, wraps, timeline or manage-proof hash exists.
 * lib/diary/credentials.ts SAVE_CREDENTIAL_LUA checks the same keys.
 */
export async function diaryCreated(): Promise<boolean> {
  return (await db().exists(RECOVERY, KEYS, TIMELINE, MANAGE)) > 0;
}

export async function initDiary(
  cid: string,
  wrap: KeyWrap,
  recovery: RecoveryRecord,
  manageHash: string
): Promise<'created' | 'exists' | 'gone'> {
  const result = await db().eval(
    INIT_LUA,
    [RECOVERY, KEYS, TIMELINE, MANAGE, CRED_CIDS],
    [cid, JSON.stringify(wrap), JSON.stringify(recovery), manageHash]
  );
  if (result === 1) return 'created';
  return result === -1 ? 'gone' : 'exists';
}

export async function linkKey(
  cid: string,
  wrap: KeyWrap
): Promise<'linked' | 'exists' | 'uninitialized' | 'gone'> {
  const result = await db().eval(
    LINK_LUA,
    [RECOVERY, KEYS, CRED_CIDS],
    [cid, JSON.stringify(wrap)]
  );
  if (result === 1) return 'linked';
  if (result === 0) return 'exists';
  if (result === -2) return 'gone';
  return 'uninitialized';
}

/**
 * Stores a sealed entry at instant `a`, or the first free millisecond after
 * it, claiming the pending photos `photos` for it. `agent` is the connection
 * it is written for, left out for the owner's own: 'gone' once that one was
 * turned off. Refused before Redis sees it when its ciphertext is larger than
 * a read may accept, so one stored entry can never make the diary unreadable.
 */
export async function addEntry(
  id: string,
  a: number,
  sealed: Sealed,
  photos: string[] = [],
  agent = ''
): Promise<
  | 'added'
  | 'exists'
  | 'too-long'
  | 'busy'
  | 'full'
  | 'photo-gone'
  | 'gone'
  | 'uninitialized'
> {
  const value: StoredEntry = { v: 1, iv: sealed.iv, ct: sealed.ct, a };
  if (!diaryStoredEntrySchema.safeParse(value).success) return 'too-long';
  const open = JSON.stringify({ v: 1, iv: sealed.iv, ct: sealed.ct }).slice(0, -1);
  const result = await db().eval(
    ADD_ENTRY_LUA,
    [RECOVERY, ENTRIES, TIMELINE, BYTES, PHOTOS, PHOTO_PENDING, ENTRY_PHOTOS, AGENTS],
    [
      id,
      open,
      String(a),
      String(DIARY_ENTRIES_MAX),
      String(DIARY_BYTES_MAX),
      String(NUDGE_MAX),
      String(Date.now() - PHOTO_PENDING_MS),
      agent,
      ...photos,
    ]
  );
  if (result === 1) return 'added';
  if (result === 0) return 'exists';
  if (result === -2) return 'full';
  if (result === -3) return 'busy';
  if (result === -4) return 'photo-gone';
  if (result === -5) return 'gone';
  return 'uninitialized';
}

/** Deletes an entry; its photos go to the trash in the same script. */
export async function deleteEntry(id: string): Promise<boolean> {
  const result = await db().eval(
    DELETE_ENTRY_LUA,
    [
      ENTRIES,
      TIMELINE,
      BYTES,
      ENTRY_PHOTOS,
      PHOTO_TRASH,
      PHOTOS,
      PHOTO_BYTES,
      PHOTO_TRASH_BYTES,
    ],
    [id, String(Date.now())]
  );
  return result === 1;
}

/**
 * Records a photo, audio file or video part uploader `agent` (a connection,
 * or OWNER_UPLOADER) uploaded as pending; its bytes go to R2 right after.
 * 'gone' when that connection was turned off.
 * The record is serialised here, `v` and `e` first and `b` before `k`, as
 * ADD_ENTRY_LUA and DROP_PHOTO_LUA expect; `k` is only written for a video part.
 */
export async function addPendingPhoto(
  id: string,
  { b, t, w, h, at, k }: Omit<PhotoRecord, 'v' | 'e'>,
  agent: string
): Promise<'added' | 'exists' | 'full' | 'budget' | 'gone' | 'uninitialized'> {
  const result = await db().eval(
    ADD_PHOTO_LUA,
    [RECOVERY, PHOTOS, PHOTO_PENDING, PHOTO_BYTES, photoBudget(agent), AGENTS],
    [
      id,
      JSON.stringify({ v: 1, e: null, b, t, w, h, at, ...(k && { k }) }),
      String(at),
      String(b),
      String(DIARY_PHOTO_BYTES_MAX),
      String(PHOTO_AGENT_BYTES_PER_DAY),
      String(at - DAY_MS),
      String(DAY_MS),
      agent === OWNER_UPLOADER ? '' : agent,
    ]
  );
  if (result === 1) return 'added';
  if (result === 0) return 'exists';
  if (result === -2) return 'full';
  if (result === -3) return 'budget';
  if (result === -4) return 'gone';
  return 'uninitialized';
}

/**
 * Forgets a pending photo or audio file of connection `agent` as if it was
 * never uploaded (DROP_PHOTO_LUA): true when it was dropped, false when it
 * was not pending. Its R2 object is the caller's to delete.
 */
export async function dropPendingPhoto(id: string, agent: string): Promise<boolean> {
  const result = await db().eval(
    DROP_PHOTO_LUA,
    [PHOTOS, PHOTO_PENDING, PHOTO_BYTES, photoBudget(agent)],
    [id]
  );
  return result === 1;
}

/** The bytes counted toward DIARY_PHOTO_BYTES_MAX, and that cap: what the record page shows. */
export async function photoRoom(): Promise<{ used: number; max: number }> {
  return {
    used: Number((await db().get(PHOTO_BYTES)) ?? 0),
    max: DIARY_PHOTO_BYTES_MAX,
  };
}

/** A photo or audio file's record, or null when there is none or it is malformed. */
async function photoRecord(id: string): Promise<PhotoRecord | null> {
  const value = await db().hget(PHOTOS, id);
  const result = diaryPhotoRecordSchema.safeParse(
    typeof value === 'string' ? safeJson(value) : value
  );
  return result.success ? result.data : null;
}

/** An uploaded photo or audio file still waiting for its entry (and not expired), or null. */
export async function pendingPhoto(id: string): Promise<PhotoRecord | null> {
  const [record, since] = await Promise.all([
    photoRecord(id),
    db().zscore(PHOTO_PENDING, id),
  ]);
  const fresh = since !== null && Number(since) >= Date.now() - PHOTO_PENDING_MS;
  return record && record.e === null && fresh ? record : null;
}

/**
 * The records of `ids`, in their order, that wait for an entry (as
 * pendingPhoto answers) and that uploader `agent` itself sent: its budget
 * holds them, as DROP_PHOTO_LUA checks. Null for every other id. Two round
 * trips.
 */
export async function pendingUploads(
  ids: string[],
  agent: string
): Promise<(PhotoRecord | null)[]> {
  if (ids.length === 0) return [];
  const [records, since] = await db()
    .pipeline()
    .hmget<Record<string, unknown>>(PHOTOS, ...ids)
    .zmscore(PHOTO_PENDING, ids)
    .exec<[Record<string, unknown> | null, (number | null)[] | null]>();
  const oldest = Date.now() - PHOTO_PENDING_MS;
  const members: string[] = [];
  const waiting = ids.map((id, i) => {
    const at = since?.[i];
    const value = records?.[id];
    const record = diaryPhotoRecordSchema.safeParse(
      typeof value === 'string' ? safeJson(value) : value
    );
    if (!record.success || record.data.e !== null || at == null || Number(at) < oldest) {
      return null;
    }
    members.push(`${id}:${record.data.b}`);
    return record.data;
  });
  if (members.length === 0) return waiting;
  const spent = await db().zmscore(photoBudget(agent), members);
  let next = 0;
  return waiting.map((record) => (record && spent?.[next++] != null ? record : null));
}

/**
 * A photo or audio file that belongs to an entry still in the diary, or null
 * (unknown, pending, trashed).
 */
export async function livePhoto(id: string): Promise<PhotoRecord | null> {
  const [record, trashed] = await Promise.all([
    photoRecord(id),
    db().zscore(PHOTO_TRASH, id),
  ]);
  return record && record.e !== null && trashed === null ? record : null;
}

/**
 * The ids among `ids` that livePhoto would answer, in their order: the record
 * parses, belongs to an entry and is not in the trash. One round trip.
 */
export async function liveFiles(ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const [records, trashed] = await db()
    .pipeline()
    .hmget<Record<string, unknown>>(PHOTOS, ...ids)
    .zmscore(PHOTO_TRASH, ids)
    .exec<[Record<string, unknown> | null, (number | null)[] | null]>();
  return ids.filter((id, i) => {
    if (trashed?.[i] != null) return false;
    const value = records?.[id];
    const record = diaryPhotoRecordSchema.safeParse(
      typeof value === 'string' ? safeJson(value) : value
    );
    return record.success && record.data.e !== null;
  });
}

/**
 * The stored bytes (`b`) of each record of `ids`, in their order; null for an
 * id with no record or a malformed one. One round trip.
 */
export async function fileSizes(ids: string[]): Promise<(number | null)[]> {
  if (ids.length === 0) return [];
  const records = await db().hmget<Record<string, unknown>>(PHOTOS, ...ids);
  return ids.map((id) => {
    const value = records?.[id];
    const record = diaryPhotoRecordSchema.safeParse(
      typeof value === 'string' ? safeJson(value) : value
    );
    return record.success ? record.data.b : null;
  });
}

/**
 * Up to `limit` photos and audio files due to be purged at `now`: pending for longer than
 * PHOTO_PENDING_MS plus PURGE_SLACK_MS, and with `trash`, up to `limit`
 * more trashed longer than PHOTO_TRASH_MS.
 */
export async function stalePhotos(
  now: number,
  limit: number,
  { trash }: { trash: boolean }
): Promise<string[]> {
  const client = db();
  const range = (key: string, before: number) =>
    client.zrange<string[]>(key, '-inf', `(${before}`, {
      byScore: true,
      offset: 0,
      count: limit,
    });
  const [pending, trashed] = await Promise.all([
    range(PHOTO_PENDING, now - PHOTO_PENDING_MS - PURGE_SLACK_MS),
    trash ? range(PHOTO_TRASH, now - PHOTO_TRASH_MS) : [],
  ]);
  return [...pending, ...trashed].map(String);
}

/**
 * Forgets the photos `ids` that are still stale at `now` (stalePhotos' rule),
 * after their R2 objects were deleted; returns how many.
 */
export async function purgePhotos(ids: string[], now: number): Promise<number> {
  if (ids.length === 0) return 0;
  const result = await db().eval(
    PURGE_PHOTOS_LUA,
    [PHOTOS, PHOTO_PENDING, PHOTO_TRASH, PHOTO_BYTES, PHOTO_TRASH_BYTES],
    [
      String(now - PHOTO_PENDING_MS - PURGE_SLACK_MS),
      String(now - PHOTO_TRASH_MS),
      ...ids,
    ]
  );
  return Number(result);
}

/**
 * Bytes one read of stored values answers at most: a timeline page stays well
 * under the platform's response size limit, and no reply grows with the diary.
 */
const READ_BYTES_MAX = 2_000_000;
/** Fields one read asks for at most, so a single script never holds Redis for long. */
const READ_FIELDS_MAX = 2_000;

/**
 * The values of hash `key`'s `fields`, in order, null for one it lacks: as
 * many from the start as fit READ_BYTES_MAX (at least one), so a shorter
 * answer means the rest were not read.
 */
async function readFields(key: string, fields: string[]): Promise<unknown[]> {
  if (fields.length === 0) return [];
  return db().eval<string[], unknown[]>(
    READ_FIELDS_LUA,
    [key],
    [String(READ_BYTES_MAX), ...fields]
  );
}

/**
 * Every field of hash `key` that `read` accepts, in the hash's order, a
 * bounded read at a time. A field added or deleted meanwhile may be missing.
 */
async function readHash<T>(
  key: string,
  read: (id: string, value: unknown) => T | null
): Promise<T[]> {
  const ids = (await db().hkeys(key)).map(String);
  const out: T[] = [];
  for (let at = 0; at < ids.length;) {
    const values = await readFields(key, ids.slice(at, at + READ_FIELDS_MAX));
    for (const value of values) {
      const item = read(ids[at++], value);
      if (item !== null) out.push(item);
    }
  }
  return out;
}

/** Every readable photo record, with its id. */
async function allPhotos(): Promise<ListedPhoto[]> {
  return readHash(PHOTOS, (id, value) => {
    const raw = typeof value === 'string' ? safeJson(value) : value;
    const result = diaryPhotoRecordSchema.safeParse(raw);
    return result.success ? { id, ...result.data } : null;
  });
}

/**
 * The ids of every photo, audio and video file an entry claims, live or in
 * the trash: the files the second copy keeps. Uploads no entry claimed are
 * left out.
 */
export async function claimedPhotoIds(): Promise<string[]> {
  return (await allPhotos()).filter((p) => p.e !== null).map((p) => p.id);
}

/** When an entry is dated (ms), or null when there is none; its ciphertext is not read. */
export async function entryInstant(id: string): Promise<number | null> {
  return msOf(await db().zscore(TIMELINE, id));
}

/** A stored entry, or null when its value is malformed: one bad record never hides the rest. */
function listed(id: string, value: unknown): ListedEntry | null {
  const raw = typeof value === 'string' ? safeJson(value) : value;
  const result = diaryStoredEntrySchema.safeParse(raw);
  return result.success ? { id, ...result.data } : null;
}

/**
 * The stored entries for `ids`, in that order, ids with no readable entry
 * skipped, from the first `read` ids: all of them unless their entries pass
 * READ_BYTES_MAX.
 */
async function entriesFor(
  ids: string[]
): Promise<{ entries: ListedEntry[]; read: number }> {
  const values = await readFields(ENTRIES, ids);
  const entries = values.flatMap((value, i) => listed(ids[i], value) ?? []);
  return { entries, read: values.length };
}

/**
 * Up to `limit` entries dated before `before` (ms, exclusive) and from
 * `since` (ms, inclusive), newest first, and at most READ_BYTES_MAX of
 * stored entries (never fewer than one). `next` is where the following
 * page starts, or null on the last page; it comes from the timeline itself,
 * so skipped or just-deleted entries never end the paging early.
 */
export async function listTimeline(opts: {
  before?: number;
  since?: number;
  limit: number;
}): Promise<{ entries: ListedEntry[]; next: number | null }> {
  const max: '+inf' | `(${number}` =
    opts.before === undefined ? '+inf' : `(${opts.before}`;
  const min = opts.since ?? '-inf';
  const flat = await db().zrange<(string | number)[]>(TIMELINE, max, min, {
    byScore: true,
    rev: true,
    offset: 0,
    count: opts.limit,
    withScores: true,
  });
  const ids: string[] = [];
  for (let i = 0; i < flat.length; i += 2) ids.push(String(flat[i]));
  const { entries, read } = await entriesFor(ids);
  const more = read < ids.length || ids.length === opts.limit;
  // flat is [id, score, id, score, …]: the score of the last id read.
  return { entries, next: more ? Number(flat[2 * read - 1]) : null };
}

/**
 * Entries dated in [start, end) ms, oldest first, at most `limit` and at most
 * READ_BYTES_MAX of stored entries; `cut` when either left some out.
 */
export async function entriesBetween(
  start: number,
  end: number,
  limit: number
): Promise<{ entries: ListedEntry[]; cut: boolean }> {
  const found = await db().zrange<(string | number)[]>(TIMELINE, start, `(${end}`, {
    byScore: true,
    offset: 0,
    count: limit + 1,
  });
  const ids = found.slice(0, limit).map(String);
  const { entries, read } = await entriesFor(ids);
  return { entries, cut: read < found.length };
}

/** The instants (ms) of entries dated in [start, end), oldest first; no ciphertext read. */
export async function instantsBetween(start: number, end: number): Promise<number[]> {
  const flat = await db().zrange<(string | number)[]>(TIMELINE, start, `(${end}`, {
    byScore: true,
    withScores: true,
  });
  const out: number[] = [];
  for (let i = 1; i < flat.length; i += 2) out.push(Number(flat[i]));
  return out;
}

/** Every readable entry, oldest first. */
export async function allEntries(): Promise<ListedEntry[]> {
  const all = await readHash(ENTRIES, listed);
  return all.sort((x, y) => x.a - y.a || (x.id < y.id ? -1 : 1));
}

/** Adds connection `id`, authorised by the passkey with credential hash `cid`. */
export async function addAgent(
  id: string,
  record: AgentRecord,
  cid: string
): Promise<'added' | 'exists' | 'full' | 'gone' | 'uninitialized'> {
  const result = await db().eval(
    ADD_AGENT_LUA,
    [RECOVERY, AGENTS, CRED_CIDS],
    [id, JSON.stringify(record), String(DIARY_AGENTS_MAX), cid]
  );
  if (result === 1) return 'added';
  if (result === 0) return 'exists';
  if (result === -2) return 'full';
  if (result === -3) return 'gone';
  return 'uninitialized';
}

export async function getAgent(id: string): Promise<AgentRecord | null> {
  const value = await db().hget(AGENTS, id);
  return value === null ? null : parse(diaryAgentRecordSchema, value, `agent ${id}`);
}

/** A stored instant (ms), or null for none or a malformed one. */
function msOf(value: unknown): number | null {
  const ms = Number(value);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/** Every connection, newest first, with when it was last used and last kept. */
export async function listAgents(): Promise<ListedAgent[]> {
  const client = db();
  const [agents, used, kept] = await Promise.all([
    client.hgetall<Record<string, unknown>>(AGENTS),
    client.hgetall<Record<string, unknown>>(AGENT_USED),
    client.hgetall<Record<string, unknown>>(AGENT_KEPT),
  ]);
  return Object.entries(agents ?? {})
    .map(([id, value]) => ({
      id,
      ...parse(diaryAgentRecordSchema, value, `agent ${id}`),
      used: msOf(used?.[id]),
      kept: msOf(kept?.[id]),
    }))
    .sort((x, y) => y.at - x.at);
}

/** When a connection was last used and last kept (ms), each null when never. */
export async function agentActivity(
  id: string
): Promise<{ used: number | null; kept: number | null }> {
  const client = db();
  const [used, kept] = await Promise.all([
    client.hget(AGENT_USED, id),
    client.hget(AGENT_KEPT, id),
  ]);
  return { used: msOf(used), kept: msOf(kept) };
}

/** Records a connection's use; best effort, never in the way of the request. */
export async function touchAgent(id: string, at: number): Promise<void> {
  await db().hset(AGENT_USED, { [id]: at });
}

/**
 * The owner keeps a connection at `now`: its new expiry, 'expired' when it
 * was already past its idle days (it is removed instead), or null when there
 * is no such connection.
 */
export async function keepAgent(
  id: string,
  now: number
): Promise<number | 'expired' | null> {
  const record = await getAgent(id);
  if (!record) return null;
  const result = Number(
    await db().eval(
      KEEP_AGENT_LUA,
      [AGENTS, AGENT_USED, AGENT_KEPT],
      [id, String(now - AGENT_IDLE_MS), String(record.at), String(now)]
    )
  );
  if (result === 0) return null;
  return result === -1 ? 'expired' : result + AGENT_IDLE_MS;
}

/** Turns a connection off: its wrap is gone, so its secret opens nothing. */
export async function removeAgent(id: string): Promise<boolean> {
  return (
    (await db().eval(REMOVE_AGENT_LUA, [AGENTS, AGENT_USED, AGENT_KEPT], [id])) === 1
  );
}

/**
 * Removes a connection made at `at` that is past its idle days at `now`,
 * judged on its latest use and keep in the same script: 'active' when it was
 * used or kept meanwhile, the only answer that leaves the link working;
 * 'gone' when another request removed it first.
 */
export async function removeExpiredAgent(
  id: string,
  at: number,
  now: number
): Promise<'removed' | 'gone' | 'active'> {
  const result = await db().eval(
    REMOVE_AGENT_LUA,
    [AGENTS, AGENT_USED, AGENT_KEPT],
    [id, String(now - AGENT_IDLE_MS), String(at)]
  );
  if (result === -1) return 'active';
  return result === 1 ? 'removed' : 'gone';
}

export type DiaryExport = {
  v: 2;
  exportedAt: string;
  recovery: RecoveryRecord | null;
  /** Always empty, kept so the format stays v2: no wrap is exported (exportAll). */
  keys: Record<string, never>;
  entries: ListedEntry[];
  /** Which R2 photo object belongs to which entry; the bytes stay in R2. */
  photos: ListedPhoto[];
};

/**
 * The whole diary, ciphertext only, for the nightly backup, read in bounded
 * pieces. Agent connections and passkey wraps stay out: a backup plus a
 * turned-off link or a removed passkey must not open the diary. The recovery
 * key opens everything in it. The files' records are read after the entries,
 * so each entry's files are listed as its own.
 */
export async function exportAll(): Promise<DiaryExport> {
  const recovery = await db().get(RECOVERY);
  const entries = await allEntries();
  const photos = await allPhotos();
  return {
    v: 2,
    exportedAt: new Date().toISOString(),
    recovery: recovery === null ? null : parse(diaryRecoverySchema, recovery, 'recovery'),
    keys: {},
    entries,
    photos,
  };
}
