import { Ratelimit, type Duration } from '@upstash/ratelimit';
import { redis } from '@/lib/redis';
import { getIP } from '@/lib/request';
import { addressHolder } from '@/lib/visitors/network';

/**
 * Factory for constructing Upstash Ratelimit instances.
 * Handles the common pattern: redis ? new Ratelimit({...}) : null
 * Centralizes the construction to avoid duplication.
 */
export function makeRatelimit(
  prefix: string,
  count: number,
  window: Duration
): Ratelimit | null {
  return redis
    ? new Ratelimit({
        redis,
        limiter: Ratelimit.slidingWindow(count, window),
        prefix,
      })
    : null;
}

/**
 * limit() for a bucket that guards a secret. Upstash answers a call that
 * outlives its timeout (5 s by default) with `{ success: true, reason:
 * 'timeout' }` rather than throwing, which would let every guess through
 * unmetered during exactly the outage an attacker waits for. This turns that
 * answer into a throw, so the caller's outage handling decides instead.
 * `rate` is how much of the budget this call spends (bytes, say, not calls).
 */
export async function limitStrict(
  limiter: Ratelimit,
  id: string,
  rate = 1
): Promise<boolean> {
  const { success, reason } = await limiter.limit(id, { rate });
  if (reason === 'timeout') throw new Error('rate limiter timed out');
  return success;
}

/**
 * One request against a per-IP bucket: false once the IP's budget is spent.
 * All addresses of an IPv6 /64 share one, as one connection has them all.
 * No store, or an IP that resolves to 'unknown', passes unmetered: one shared
 * 'unknown' bucket would let a single client lock out everyone behind it.
 * A store error throws, so the caller decides how to fail.
 */
export async function limitByIP(
  limiter: Ratelimit | null,
  req: { headers: { get(name: string): string | null } }
): Promise<boolean> {
  if (!limiter) return true;
  const ip = getIP(req);
  if (ip === 'unknown') return true;
  const { success } = await limiter.limit(addressHolder(ip));
  return success;
}

/** The slice of the Upstash client a daily allowance needs. */
export type DailyStore = {
  incr(key: string): Promise<number>;
  decr(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<unknown>;
};

export type DailySlot = {
  /** Which of the day's slots this is, from 1. */
  number: number;
  /** Puts it back, for work that did not happen. Never throws. */
  release(): Promise<void>;
};

/**
 * Takes one of `max` slots of the UTC day, or null when none is left. Taken in
 * one atomic step before the work, so requests at the same moment cannot pass
 * the cap together. A store error throws, so the caller decides how to fail.
 */
export async function takeDailySlot(
  store: DailyStore,
  prefix: string,
  max: number
): Promise<DailySlot | null> {
  const key = `${prefix}:${new Date().toISOString().slice(0, 10)}`;
  const release = async () => {
    try {
      await store.decr(key);
    } catch (err) {
      console.error(`[ratelimit] ${prefix} slot not returned:`, err);
    }
  };
  const number = await store.incr(key);
  if (number === 1) await store.expire(key, 2 * 86_400);
  if (number <= max) return { number, release };
  await release();
  return null;
}
