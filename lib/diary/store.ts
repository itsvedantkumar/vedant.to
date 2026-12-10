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
 *   diary:agents      hash    agent id → { v, hash, wrap, label, tz, at }
 *   diary:agent-used  hash    agent id → last use ms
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
  diaryStoredEntrySchema,
} from '@/lib/validation';
import type { KeyWrap, RecoveryRecord, Sealed } from '@/lib/diary/crypto.mjs';

const RECOVERY = 'diary:recovery';
const KEYS = 'diary:keys';
const ENTRIES = 'diary:entries';
const TIMELINE = 'diary:timeline';
const AGENTS = 'diary:agents';
const AGENT_USED = 'diary:agent-used';

/** Entries the diary holds at most: a bound on what a leaked link can pile up. */
export const DIARY_ENTRIES_MAX = 100_000;

export type StoredEntry = z.output<typeof diaryStoredEntrySchema>;
export type ListedEntry = { id: string } & StoredEntry;
export type AgentRecord = z.output<typeof diaryAgentRecordSchema>;
export type ListedAgent = { id: string; used: number | null } & AgentRecord;

/** A stored value failed its schema: never served, never overwritten blind. */
export class DiaryDataError extends Error {
  constructor(what: string) {
    super(`diary data malformed: ${what}`);
    this.name = 'DiaryDataError';
  }
}

class DiaryUnavailableError extends Error {
  constructor() {
    super('Upstash Redis is not configured — the diary is unavailable');
    this.name = 'DiaryUnavailableError';
  }
}

export function isDiaryUnavailable(err: unknown): boolean {
  return err instanceof DiaryUnavailableError;
}

function db() {
  if (!redis) throw new DiaryUnavailableError();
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
 * Creates the diary: the recovery record and the first passkey's wrap, in one
 * script, only if no diary exists. The first unlock wins; a later init can
 * never replace the data key everything is encrypted under.
 */
export const INIT_LUA = `
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
redis.call('SET', KEYS[1], ARGV[3])
redis.call('HSET', KEYS[2], ARGV[1], ARGV[2])
return 1
`;

/** Adds a passkey's wrap, never replacing one: -1 no diary, 0 exists, 1 added. */
export const LINK_LUA = `
if redis.call('EXISTS', KEYS[1]) == 0 then return -1 end
return redis.call('HSETNX', KEYS[2], ARGV[1], ARGV[2])
`;

/**
 * Adds an entry under a fresh id: -1 no diary, -2 full, -3 another entry has
 * this instant, 0 id taken, 1 added. The hash and the timeline change together
 * or not at all. Instants are unique so the timeline pages exactly by them.
 */
export const ADD_ENTRY_LUA = `
if redis.call('EXISTS', KEYS[1]) == 0 then return -1 end
if redis.call('ZCARD', KEYS[3]) >= tonumber(ARGV[4]) then return -2 end
if redis.call('ZCOUNT', KEYS[3], ARGV[3], ARGV[3]) > 0 then return -3 end
if redis.call('HSETNX', KEYS[2], ARGV[1], ARGV[2]) == 0 then return 0 end
redis.call('ZADD', KEYS[3], ARGV[3], ARGV[1])
return 1
`;

/** How far (ms) an entry's instant may move to make room for another at the same instant. */
const NUDGE_MAX = 1000;

/** Removes an entry from both keys: 1 removed, 0 there was none. */
export const DELETE_ENTRY_LUA = `
redis.call('ZREM', KEYS[2], ARGV[1])
return redis.call('HDEL', KEYS[1], ARGV[1])
`;

/** Adds an agent connection: -1 no diary, -2 at the limit, 0 id taken, 1 added. */
export const ADD_AGENT_LUA = `
if redis.call('EXISTS', KEYS[1]) == 0 then return -1 end
if redis.call('HLEN', KEYS[2]) >= tonumber(ARGV[3]) then return -2 end
return redis.call('HSETNX', KEYS[2], ARGV[1], ARGV[2])
`;

export async function getRecovery(): Promise<RecoveryRecord | null> {
  const value = await db().get(RECOVERY);
  return value === null ? null : parse(diaryRecoverySchema, value, 'recovery');
}

export async function getKeyWrap(cid: string): Promise<KeyWrap | null> {
  const value = await db().hget(KEYS, cid);
  return value === null ? null : parse(diaryKeyWrapSchema, value, 'key wrap');
}

export async function initDiary(
  cid: string,
  wrap: KeyWrap,
  recovery: RecoveryRecord
): Promise<'created' | 'exists'> {
  const result = await db().eval(
    INIT_LUA,
    [RECOVERY, KEYS],
    [cid, JSON.stringify(wrap), JSON.stringify(recovery)]
  );
  return result === 1 ? 'created' : 'exists';
}

export async function linkKey(
  cid: string,
  wrap: KeyWrap
): Promise<'linked' | 'exists' | 'uninitialized'> {
  const result = await db().eval(LINK_LUA, [RECOVERY, KEYS], [cid, JSON.stringify(wrap)]);
  if (result === 1) return 'linked';
  if (result === 0) return 'exists';
  return 'uninitialized';
}

/**
 * Stores a sealed entry. When another entry already has instant `a` (two
 * entries "at 7:30 pm"), this one moves a millisecond later until it fits:
 * the sealed text and its displayed time are unchanged.
 */
export async function addEntry(
  id: string,
  a: number,
  sealed: Sealed
): Promise<'added' | 'exists' | 'full' | 'uninitialized'> {
  for (let at = a; at <= a + NUDGE_MAX; at++) {
    const value: StoredEntry = { v: 1, iv: sealed.iv, ct: sealed.ct, a: at };
    const result = await db().eval(
      ADD_ENTRY_LUA,
      [RECOVERY, ENTRIES, TIMELINE],
      [id, JSON.stringify(value), String(at), String(DIARY_ENTRIES_MAX)]
    );
    if (result === -3) continue;
    if (result === 1) return 'added';
    if (result === 0) return 'exists';
    if (result === -2) return 'full';
    return 'uninitialized';
  }
  return 'full';
}

export async function deleteEntry(id: string): Promise<boolean> {
  return (await db().eval(DELETE_ENTRY_LUA, [ENTRIES, TIMELINE], [id])) === 1;
}

/** The stored entries for `ids`, in that order; ids with no entry are skipped. */
async function entriesFor(ids: string[]): Promise<ListedEntry[]> {
  if (ids.length === 0) return [];
  const values = (await db().hmget<Record<string, unknown>>(ENTRIES, ...ids)) ?? {};
  return ids.flatMap((id) =>
    values[id] == null
      ? []
      : [{ id, ...parse(diaryStoredEntrySchema, values[id], `entry ${id}`) }]
  );
}

/** Up to `limit` entries dated before `before` (ms, exclusive), newest first. */
export async function listTimeline(opts: {
  before?: number;
  limit: number;
}): Promise<ListedEntry[]> {
  const max: '+inf' | `(${number}` =
    opts.before === undefined ? '+inf' : `(${opts.before}`;
  const ids = await db().zrange<string[]>(TIMELINE, max, '-inf', {
    byScore: true,
    rev: true,
    offset: 0,
    count: opts.limit,
  });
  return entriesFor(ids);
}

/** Entries dated in [start, end) ms, oldest first, at most `limit`. */
export async function entriesBetween(
  start: number,
  end: number,
  limit: number
): Promise<ListedEntry[]> {
  const ids = await db().zrange<string[]>(TIMELINE, start, `(${end}`, {
    byScore: true,
    offset: 0,
    count: limit,
  });
  return entriesFor(ids);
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

/** Every entry, oldest first. */
export async function allEntries(): Promise<ListedEntry[]> {
  const all = (await db().hgetall<Record<string, unknown>>(ENTRIES)) ?? {};
  return Object.entries(all)
    .map(([id, value]) => ({
      id,
      ...parse(diaryStoredEntrySchema, value, `entry ${id}`),
    }))
    .sort((x, y) => x.a - y.a || (x.id < y.id ? -1 : 1));
}

export async function addAgent(
  id: string,
  record: AgentRecord
): Promise<'added' | 'exists' | 'full' | 'uninitialized'> {
  const result = await db().eval(
    ADD_AGENT_LUA,
    [RECOVERY, AGENTS],
    [id, JSON.stringify(record), String(DIARY_AGENTS_MAX)]
  );
  if (result === 1) return 'added';
  if (result === 0) return 'exists';
  if (result === -2) return 'full';
  return 'uninitialized';
}

export async function getAgent(id: string): Promise<AgentRecord | null> {
  const value = await db().hget(AGENTS, id);
  return value === null ? null : parse(diaryAgentRecordSchema, value, `agent ${id}`);
}

/** Every connection, newest first, with when it was last used. */
export async function listAgents(): Promise<ListedAgent[]> {
  const client = db();
  const [agents, used] = await Promise.all([
    client.hgetall<Record<string, unknown>>(AGENTS),
    client.hgetall<Record<string, unknown>>(AGENT_USED),
  ]);
  return Object.entries(agents ?? {})
    .map(([id, value]) => {
      const last = Number(used?.[id]);
      return {
        id,
        ...parse(diaryAgentRecordSchema, value, `agent ${id}`),
        used: Number.isFinite(last) && last > 0 ? last : null,
      };
    })
    .sort((x, y) => y.at - x.at);
}

/** Records a connection's use; best effort, never in the way of the request. */
export async function touchAgent(id: string, at: number): Promise<void> {
  await db().hset(AGENT_USED, { [id]: at });
}

/** Turns a connection off: its wrap is gone, so its secret opens nothing. */
export async function removeAgent(id: string): Promise<boolean> {
  const client = db();
  const [removed] = await Promise.all([
    client.hdel(AGENTS, id),
    client.hdel(AGENT_USED, id),
  ]);
  return removed === 1;
}

export type DiaryExport = {
  v: 2;
  exportedAt: string;
  recovery: RecoveryRecord | null;
  keys: Record<string, KeyWrap>;
  entries: ListedEntry[];
};

/**
 * The whole diary, ciphertext only, for the nightly backup. Agent
 * connections stay out: a backup plus an old, turned-off link must not open
 * the diary. The recovery key opens everything in it.
 */
export async function exportAll(): Promise<DiaryExport> {
  const client = db();
  const [recovery, keys, entries] = await Promise.all([
    client.get(RECOVERY),
    client.hgetall<Record<string, unknown>>(KEYS),
    allEntries(),
  ]);
  return {
    v: 2,
    exportedAt: new Date().toISOString(),
    recovery: recovery === null ? null : parse(diaryRecoverySchema, recovery, 'recovery'),
    keys: Object.fromEntries(
      Object.entries(keys ?? {}).map(([k, v]) => [
        k,
        parse(diaryKeyWrapSchema, v, `key wrap ${k}`),
      ])
    ),
    entries,
  };
}
