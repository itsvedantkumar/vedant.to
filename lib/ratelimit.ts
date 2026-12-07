import { Ratelimit, type Duration } from '@upstash/ratelimit';
import { redis } from '@/lib/redis';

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
