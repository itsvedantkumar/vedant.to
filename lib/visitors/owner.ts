// The owner's own addresses, as the server saw them: at a passkey sign-in on
// the admin host and on each signed-in load of the analytics pages. "Probably
// you" starts only from these. A browser's owner mark alone cannot be trusted
// for it: anyone can set the cookie, or forge the flag with the public token,
// and would otherwise hide everyone sharing their home line that day. Kept in
// Redis for 400 days, renewed on every sign-in and load. Never throws: a Redis
// failure leaves sign-in and the pages as they are.
import { getTrustedIP } from '@/lib/request';
import { redis } from '@/lib/redis';
import { isPublicAddress } from '@/lib/visitors/network';

const KEEP_SECONDS = 400 * 86_400;
// @upstash/redis has no timeout of its own and retries: a slow Redis must not
// hold a valid sign-in or an admin page past this.
const RECORD_WAIT_MS = 1_000;

const ownerKey = (ip: string) => `visitors:owner-ip:${ip}`;

type Store = {
  set(key: string, value: unknown, opts: { ex: number }): Promise<unknown>;
  mget(...keys: string[]): Promise<unknown[]>;
};

/**
 * Notes the request's platform-verified address as the owner's, waiting at
 * most a second for Redis. Call only after a session check.
 */
export async function recordOwnerAddress(req: {
  headers: { get(name: string): string | null };
}): Promise<void> {
  const store = redis as Store | null;
  const ip = getTrustedIP(req);
  if (!store || !isPublicAddress(ip)) return;
  const timeout = Promise.withResolvers<'timeout'>();
  const timer = setTimeout(() => timeout.resolve('timeout'), RECORD_WAIT_MS);
  try {
    const done = await Promise.race([
      store.set(ownerKey(ip), 1, { ex: KEEP_SECONDS }),
      timeout.promise,
    ]);
    if (done === 'timeout')
      console.error('analytics: owner address not recorded (timeout)');
  } catch (err) {
    console.error(
      `analytics: owner address not recorded (${err instanceof Error ? err.name : 'error'})`
    );
  } finally {
    clearTimeout(timer);
  }
}

/** Which of `ips` the server has seen the owner on. Empty without Redis or when it fails. */
export async function ownerAddresses(ips: readonly string[]): Promise<Set<string>> {
  const store = redis as Store | null;
  const wanted = [...new Set(ips.filter(isPublicAddress))];
  if (!store || wanted.length === 0) return new Set();
  try {
    const values = await store.mget(...wanted.map(ownerKey));
    return new Set(
      wanted.filter((_, i) => values[i] !== null && values[i] !== undefined)
    );
  } catch (err) {
    console.error(
      `analytics: owner addresses not read (${err instanceof Error ? err.name : 'error'})`
    );
    return new Set();
  }
}
