/**
 * The owner's private notes (the dashboard's writings), sealed at rest.
 *
 * Redis layout:
 *   writings:index        sorted set, member = note id, score = updatedAt (ms)
 *   writings:note:<id>    sealed { title, body, createdAt, updatedAt }
 *   writings:titles       hash, field = note id, value = sealed { title, updatedAt },
 *                         so the list never opens a full note
 *
 * Every value is AES-256-GCM under WRITINGS_KEY with a fresh 12-byte IV, stored
 * as `v1.<iv b64url>.<ciphertext+tag b64url>`. The AAD binds each value to its
 * id and slot, so a value copied to another id or slot fails to open. Redis
 * alone (a leaked token, a backup) reads nothing.
 *
 * SERVER ONLY.
 */

import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { redis } from '@/lib/redis';
import { writingsKey } from '@/lib/env';
import type { WritingInput } from '@/lib/validation';

/** Notes the store holds at most; past it, create answers 'full'. */
export const WRITINGS_MAX = 1000;

const INDEX = 'writings:index';
const TITLES = 'writings:titles';
const noteKey = (id: string) => `writings:note:${id}`;
const noteAad = (id: string) => `writings:${id}`;
const titleAad = (id: string) => `writings:title:${id}`;

export type Writing = {
  id: string;
  title: string;
  body: string;
  /** ISO 8601. */
  createdAt: string;
  /** ISO 8601. */
  updatedAt: string;
};

export type WritingSummary = { id: string; title: string; updatedAt: string };

/** Redis or WRITINGS_KEY is missing: the routes answer 503 'not configured'. */
export class WritingsNotConfiguredError extends Error {
  constructor() {
    super('writings not configured');
    this.name = 'WritingsNotConfiguredError';
  }
}

/** A stored value that does not open: tampered, moved, or sealed under another key. */
export class WritingSealError extends Error {
  readonly id: string;
  constructor(id: string) {
    super(`writing ${id} does not open`);
    this.name = 'WritingSealError';
    this.id = id;
  }
}

type Deps = { db: NonNullable<typeof redis>; key: Buffer };

function deps(): Deps {
  const key = writingsKey();
  if (!redis || !key) throw new WritingsNotConfiguredError();
  return { db: redis, key };
}

function seal(key: Buffer, aad: string, value: unknown): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([
    cipher.update(JSON.stringify(value), 'utf8'),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  return `v1.${iv.toString('base64url')}.${ct.toString('base64url')}`;
}

function open(key: Buffer, aad: string, id: string, sealed: unknown): unknown {
  if (typeof sealed !== 'string') throw new WritingSealError(id);
  const [version, ivPart, ctPart, extra] = sealed.split('.');
  if (version !== 'v1' || !ivPart || !ctPart || extra !== undefined) {
    throw new WritingSealError(id);
  }
  const iv = Buffer.from(ivPart, 'base64url');
  const ct = Buffer.from(ctPart, 'base64url');
  if (iv.length !== 12 || ct.length < 16) throw new WritingSealError(id);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(aad));
    decipher.setAuthTag(ct.subarray(ct.length - 16));
    const plain = Buffer.concat([
      decipher.update(ct.subarray(0, ct.length - 16)),
      decipher.final(),
    ]);
    return JSON.parse(plain.toString('utf8'));
  } catch {
    throw new WritingSealError(id);
  }
}

function openNote(key: Buffer, id: string, sealed: unknown): Writing {
  const v = open(key, noteAad(id), id, sealed) as Partial<Writing>;
  if (
    typeof v?.title !== 'string' ||
    typeof v.body !== 'string' ||
    typeof v.createdAt !== 'string' ||
    typeof v.updatedAt !== 'string'
  ) {
    throw new WritingSealError(id);
  }
  return {
    id,
    title: v.title,
    body: v.body,
    createdAt: v.createdAt,
    updatedAt: v.updatedAt,
  };
}

function openSummary(key: Buffer, id: string, sealed: unknown): WritingSummary {
  const v = open(key, titleAad(id), id, sealed) as Partial<WritingSummary>;
  if (typeof v?.title !== 'string' || typeof v.updatedAt !== 'string') {
    throw new WritingSealError(id);
  }
  return { id, title: v.title, updatedAt: v.updatedAt };
}

/** Writes the note, its list entry and its index score in one transaction. */
async function put({ db, key }: Deps, note: Writing): Promise<void> {
  const { id, title, body, createdAt, updatedAt } = note;
  await db
    .multi()
    .set(noteKey(id), seal(key, noteAad(id), { title, body, createdAt, updatedAt }))
    .hset(TITLES, { [id]: seal(key, titleAad(id), { title, updatedAt }) })
    .zadd(INDEX, { score: Date.parse(updatedAt), member: id })
    .exec();
}

/**
 * Every note's title and date, newest first. A note whose list entry does not
 * open is skipped and logged by id only, so one bad value never hides the rest.
 */
export async function listWritings(): Promise<WritingSummary[]> {
  const d = deps();
  const ids = await d.db.zrange<string[]>(INDEX, 0, -1, { rev: true });
  if (ids.length === 0) return [];
  const sealed = (await d.db.hmget<Record<string, unknown>>(TITLES, ...ids)) ?? {};
  const out: WritingSummary[] = [];
  for (const id of ids) {
    try {
      out.push(openSummary(d.key, id, sealed[id]));
    } catch (err) {
      if (!(err instanceof WritingSealError)) throw err;
      console.error(`[writings] note ${id} does not open; skipped`);
    }
  }
  return out;
}

/** The full note, or null when there is none. Throws WritingSealError if it does not open. */
export async function getWriting(id: string): Promise<Writing | null> {
  const d = deps();
  const sealed = await d.db.get<string>(noteKey(id));
  if (sealed === null) return null;
  return openNote(d.key, id, sealed);
}

export async function createWriting(
  input: WritingInput
): Promise<{ id: string } | 'full'> {
  const d = deps();
  if ((await d.db.zcard(INDEX)) >= WRITINGS_MAX) return 'full';
  const id = randomUUID();
  const now = new Date().toISOString();
  await put(d, { id, ...input, createdAt: now, updatedAt: now });
  return { id };
}

/** False when no such note exists. */
export async function updateWriting(id: string, input: WritingInput): Promise<boolean> {
  const d = deps();
  const current = await getWriting(id);
  if (!current) return false;
  await put(d, { ...current, ...input, updatedAt: new Date().toISOString() });
  return true;
}

/** False when no such note exists. */
export async function deleteWriting(id: string): Promise<boolean> {
  const d = deps();
  const [removed] = await d.db
    .multi()
    .zrem(INDEX, id)
    .del(noteKey(id))
    .hdel(TITLES, id)
    .exec<[number, number, number]>();
  return removed > 0;
}
