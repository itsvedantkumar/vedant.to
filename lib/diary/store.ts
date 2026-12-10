/**
 * Redis persistence for the diary. Owns every `diary:*` key string — nothing
 * else in the codebase should build one. Node runtime only.
 *
 * Every value is ciphertext or metadata about ciphertext (docs/diary.md):
 *
 *   diary:recovery  string  the data key wrapped to the recovery public key
 *   diary:keys      hash    credential hash → the data key wrapped for that passkey
 *   diary:index     hash    day → { n: revision, u: last save ms, p: sealed preview }
 *   diary:body      hash    day → { v: 1, iv, ct } the sealed page
 *   diary:rev       hash    day → revision, the compare-and-set counter
 *
 * The server learns which days have pages, when they were saved and how big
 * they are. Never their text.
 */

import { z } from 'zod';
import { redis } from '@/lib/redis';
import {
  diaryIndexEntrySchema,
  diaryKeyWrapSchema,
  diaryRecoverySchema,
  diaryStoredBodySchema,
} from '@/lib/validation';
import type { KeyWrap, RecoveryRecord, Sealed } from '@/lib/diary/crypto.mjs';

const RECOVERY = 'diary:recovery';
const KEYS = 'diary:keys';
const INDEX = 'diary:index';
const BODY = 'diary:body';
const REV = 'diary:rev';

export type IndexEntry = z.output<typeof diaryIndexEntrySchema>;
export type StoredBody = z.output<typeof diaryStoredBodySchema>;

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
 * Saves a page if nobody saved it since `base`: {1, new revision} or
 * {0, current revision}. Two tabs editing the same day cannot silently
 * overwrite each other; the loser is told and chooses.
 */
export const SAVE_LUA = `
local cur = tonumber(redis.call('HGET', KEYS[1], ARGV[1]) or '0')
if cur ~= tonumber(ARGV[2]) then return {0, cur} end
redis.call('HSET', KEYS[1], ARGV[1], cur + 1)
redis.call('HSET', KEYS[2], ARGV[1], ARGV[3])
redis.call('HSET', KEYS[3], ARGV[1], ARGV[4])
return {1, cur + 1}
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

export type DayListing = { day: string } & IndexEntry;

/** Every day with a page, newest first. */
export async function listIndex(): Promise<DayListing[]> {
  const all = (await db().hgetall<Record<string, unknown>>(INDEX)) ?? {};
  return Object.entries(all)
    .map(([day, value]) => ({
      day,
      ...parse(diaryIndexEntrySchema, value, `index ${day}`),
    }))
    .sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0));
}

export async function getEntry(
  day: string
): Promise<{ day: string; n: number; u: number; iv: string; ct: string } | null> {
  const client = db();
  const [body, index] = await Promise.all([
    client.hget(BODY, day),
    client.hget(INDEX, day),
  ]);
  if (body === null || index === null) return null;
  const { iv, ct } = parse(diaryStoredBodySchema, body, `body ${day}`);
  const { n, u } = parse(diaryIndexEntrySchema, index, `index ${day}`);
  return { day, n, u, iv, ct };
}

export async function saveEntry(
  day: string,
  base: number,
  sealed: Sealed,
  preview: Sealed
): Promise<{ ok: true; n: number; u: number } | { ok: false; current: number }> {
  const u = Date.now();
  const body: StoredBody = { v: 1, iv: sealed.iv, ct: sealed.ct };
  const index: IndexEntry = { n: base + 1, u, p: preview };
  const result = (await db().eval(
    SAVE_LUA,
    [REV, BODY, INDEX],
    [day, String(base), JSON.stringify(body), JSON.stringify(index)]
  )) as [number, number];
  if (!Array.isArray(result) || result.length !== 2) {
    throw new DiaryDataError('save script answered unexpectedly');
  }
  const [ok, n] = result.map(Number);
  return ok === 1 ? { ok: true, n, u } : { ok: false, current: n };
}

export type DiaryExport = {
  v: 1;
  exportedAt: string;
  recovery: RecoveryRecord | null;
  keys: Record<string, KeyWrap>;
  index: Record<string, IndexEntry>;
  body: Record<string, StoredBody>;
  rev: Record<string, number>;
};

/**
 * The whole diary, ciphertext only, for the nightly backup. Five reads, each
 * validated, so a backup never carries a value the app would refuse to serve.
 */
export async function exportAll(): Promise<DiaryExport> {
  const client = db();
  const [recovery, keys, index, body, rev] = await Promise.all([
    client.get(RECOVERY),
    client.hgetall<Record<string, unknown>>(KEYS),
    client.hgetall<Record<string, unknown>>(INDEX),
    client.hgetall<Record<string, unknown>>(BODY),
    client.hgetall<Record<string, unknown>>(REV),
  ]);
  const each = <S extends z.ZodType>(
    record: Record<string, unknown> | null,
    schema: S,
    what: string
  ) =>
    Object.fromEntries(
      Object.entries(record ?? {}).map(([k, v]) => [k, parse(schema, v, `${what} ${k}`)])
    ) as Record<string, z.output<S>>;
  return {
    v: 1,
    exportedAt: new Date().toISOString(),
    recovery: recovery === null ? null : parse(diaryRecoverySchema, recovery, 'recovery'),
    keys: each(keys, diaryKeyWrapSchema, 'key wrap'),
    index: each(index, diaryIndexEntrySchema, 'index'),
    body: each(body, diaryStoredBodySchema, 'body'),
    rev: each(rev, z.coerce.number().int().min(0), 'rev'),
  };
}
