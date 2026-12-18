// An in-memory stand-in for the Upstash commands lib/writings/store.ts uses:
// GET/SET/DEL, HSET/HMGET/HDEL, ZADD/ZCARD/ZREM/ZRANGE (by rank, REV) and
// MULTI. Values are kept as the strings the store writes. `down` makes every
// command throw, as an unreachable Upstash does.

export class FakeWritingsRedis {
  strings = new Map<string, string>();
  hashes = new Map<string, Map<string, string>>();
  zsets = new Map<string, Map<string, number>>();
  down = false;

  reset(): void {
    this.strings.clear();
    this.hashes.clear();
    this.zsets.clear();
    this.down = false;
  }

  private check(): void {
    if (this.down) throw new Error('fetch failed');
  }

  async get(key: string): Promise<string | null> {
    this.check();
    return this.strings.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<'OK'> {
    this.check();
    this.strings.set(key, value);
    return 'OK';
  }

  async del(...keys: string[]): Promise<number> {
    this.check();
    return keys.filter((k) => this.strings.delete(k)).length;
  }

  async hset(key: string, values: Record<string, string>): Promise<number> {
    this.check();
    const hash = this.hashes.get(key) ?? new Map<string, string>();
    this.hashes.set(key, hash);
    let added = 0;
    for (const [f, v] of Object.entries(values)) {
      if (!hash.has(f)) added++;
      hash.set(f, v);
    }
    return added;
  }

  /** Upstash answers null when none of the fields exist. */
  async hmget(
    key: string,
    ...fields: string[]
  ): Promise<Record<string, string | null> | null> {
    this.check();
    const hash = this.hashes.get(key);
    const out: Record<string, string | null> = {};
    let found = false;
    for (const f of fields) {
      const v = hash?.get(f);
      found ||= v !== undefined;
      out[f] = v ?? null;
    }
    return found ? out : null;
  }

  async hdel(key: string, ...fields: string[]): Promise<number> {
    this.check();
    const hash = this.hashes.get(key);
    return fields.filter((f) => hash?.delete(f)).length;
  }

  async zadd(
    key: string,
    { score, member }: { score: number; member: string }
  ): Promise<number> {
    this.check();
    const zset = this.zsets.get(key) ?? new Map<string, number>();
    this.zsets.set(key, zset);
    const added = zset.has(member) ? 0 : 1;
    zset.set(member, score);
    return added;
  }

  async zcard(key: string): Promise<number> {
    this.check();
    return this.zsets.get(key)?.size ?? 0;
  }

  async zrem(key: string, ...members: string[]): Promise<number> {
    this.check();
    const zset = this.zsets.get(key);
    return members.filter((m) => zset?.delete(m)).length;
  }

  /** By rank only, as the store calls it: 0..-1, ascending or `rev`. */
  async zrange(
    key: string,
    start: number,
    stop: number,
    opts: { rev?: boolean } = {}
  ): Promise<string[]> {
    this.check();
    const ordered = [...(this.zsets.get(key) ?? [])]
      .sort(([am, as], [bm, bs]) => as - bs || (am < bm ? -1 : am > bm ? 1 : 0))
      .map(([m]) => m);
    if (opts.rev) ordered.reverse();
    return ordered.slice(start, stop === -1 ? undefined : stop + 1);
  }

  /** Queued commands run in order on exec(), all or nothing when `down`. */
  multi() {
    const queued: (() => Promise<unknown>)[] = [];
    const tx = {
      set: (k: string, v: string) => (queued.push(() => this.set(k, v)), tx),
      del: (k: string) => (queued.push(() => this.del(k)), tx),
      hset: (k: string, v: Record<string, string>) => (
        queued.push(() => this.hset(k, v)),
        tx
      ),
      hdel: (k: string, f: string) => (queued.push(() => this.hdel(k, f)), tx),
      zadd: (k: string, sm: { score: number; member: string }) => (
        queued.push(() => this.zadd(k, sm)),
        tx
      ),
      zrem: (k: string, m: string) => (queued.push(() => this.zrem(k, m)), tx),
      exec: async () => {
        this.check();
        const out: unknown[] = [];
        for (const run of queued) out.push(await run());
        return out;
      },
    };
    return tx;
  }
}
