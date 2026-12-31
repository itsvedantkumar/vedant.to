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
 */
export async function limitStrict(limiter: Ratelimit, id: string): Promise<boolean> {
  const { success, reason } = await limiter.limit(id);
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
