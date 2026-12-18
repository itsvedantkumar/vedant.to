// An in-memory stand-in for the Upstash calls lib/visitors makes (mget, set,
// incrby, expire), installed with setRedis from tests/fakes/redis.ts. Records
// every key touched, every set with its expiry and the most sets in flight at
// once; `broken` makes reads and counters throw the way a Redis outage does.
export class VisitorRedis {
  store = new Map<string, unknown>();
  keys: string[] = [];
  sets: { key: string; ex?: number }[] = [];
  expires: { key: string; seconds: number }[] = [];
  broken = false;
  /** The most `set` calls that were waiting for an answer at the same time. */
  maxSetsInFlight = 0;
  private inFlight = 0;

  async mget(...keys: string[]): Promise<unknown[]> {
    if (this.broken) throw new Error('redis down');
    this.keys.push(...keys);
    return keys.map((k) => this.store.get(k) ?? null);
  }
  async set(key: string, value: unknown, opts?: { ex?: number }): Promise<'OK'> {
    if (this.broken) throw new Error('redis down');
    this.keys.push(key);
    this.sets.push({ key, ex: opts?.ex });
    this.store.set(key, value);
    this.inFlight += 1;
    this.maxSetsInFlight = Math.max(this.maxSetsInFlight, this.inFlight);
    await Promise.resolve();
    this.inFlight -= 1;
    return 'OK';
  }
  async incrby(key: string, n: number): Promise<number> {
    if (this.broken) throw new Error('redis down');
    this.keys.push(key);
    const next = Number(this.store.get(key) ?? 0) + n;
    this.store.set(key, next);
    return next;
  }
  async expire(key: string, seconds: number): Promise<number> {
    this.expires.push({ key, seconds });
    return 1;
  }
}
