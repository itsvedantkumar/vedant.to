// An in-memory stand-in for the Upstash client, for route tests that run in
// the default suite (and on the Vercel build, where redis-server does not
// exist). Values JSON round-trip the way Upstash's do, GETDEL is atomic, and
// the Lua scripts the routes reach are emulated by their documented contracts:
//
//   ks:wa:ctr:*     the WebAuthn signature-counter CAS, by the store's own
//                   counterAdvances()
//   ks:wa:creds     the credential removal
//   diary:recovery  INIT_LUA (3 args) and LINK_LUA (2 args)
//   diary:rev       SAVE_LUA
//
// tests/integration/*.test.ts lock each emulated contract against the real
// script on redis-server.

type Json = unknown;

/** Upstash parses a reply that is JSON and returns anything else as a string. */
function deserialize(raw: string): Json {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export class FakeRedis {
  strings = new Map<string, string>();
  sets = new Map<string, Set<string>>();
  hashes = new Map<string, Map<string, string>>();
  /** Bound after the WebAuthn store loads: the counter script's rule, from the store itself. */
  counterAdvances: ((current: number, next: number) => boolean) | null = null;
  /** Every command name, in order; tests assert on what a refused request did NOT do. */
  calls: string[] = [];

  reset(): void {
    this.strings.clear();
    this.sets.clear();
    this.hashes.clear();
    this.calls.length = 0;
  }

  async get(key: string): Promise<Json> {
    this.calls.push('get');
    const raw = this.strings.get(key);
    return raw === undefined ? null : deserialize(raw);
  }

  async set(key: string, value: Json, _opts?: { ex?: number }): Promise<'OK'> {
    this.calls.push('set');
    this.strings.set(key, JSON.stringify(value));
    return 'OK';
  }

  async getdel(key: string): Promise<Json> {
    const value = await this.get(key);
    this.strings.delete(key);
    return value;
  }

  async del(...keys: string[]): Promise<number> {
    this.calls.push('del');
    let n = 0;
    for (const k of keys) {
      if (this.strings.delete(k) || this.sets.delete(k) || this.hashes.delete(k)) n++;
    }
    return n;
  }

  async exists(...keys: string[]): Promise<number> {
    this.calls.push('exists');
    return keys.filter(
      (k) => this.strings.has(k) || this.sets.has(k) || this.hashes.has(k)
    ).length;
  }

  async sadd(key: string, ...members: string[]): Promise<number> {
    this.calls.push('sadd');
    const set = this.sets.get(key) ?? new Set<string>();
    this.sets.set(key, set);
    const before = set.size;
    for (const m of members) set.add(m);
    return set.size - before;
  }

  async scard(key: string): Promise<number> {
    this.calls.push('scard');
    return this.sets.get(key)?.size ?? 0;
  }

  async smembers(key: string): Promise<string[]> {
    this.calls.push('smembers');
    return [...(this.sets.get(key) ?? [])];
  }

  private hash(key: string): Map<string, string> {
    const hash = this.hashes.get(key) ?? new Map<string, string>();
    this.hashes.set(key, hash);
    return hash;
  }

  async hget(key: string, field: string): Promise<Json> {
    this.calls.push('hget');
    const raw = this.hashes.get(key)?.get(field);
    return raw === undefined ? null : deserialize(raw);
  }

  async hgetall(key: string): Promise<Record<string, Json> | null> {
    this.calls.push('hgetall');
    const hash = this.hashes.get(key);
    if (!hash || hash.size === 0) return null;
    return Object.fromEntries([...hash].map(([f, raw]) => [f, deserialize(raw)]));
  }

  /** Raw string writes, as a Lua script's HSET makes them. */
  hsetRaw(key: string, field: string, raw: string): void {
    this.hash(key).set(field, raw);
  }

  /** Queued commands applied back to back on exec(), as MULTI/EXEC does. */
  multi() {
    const queued: (() => Promise<unknown>)[] = [];
    const tx = {
      set: (key: string, value: Json) => (queued.push(() => this.set(key, value)), tx),
      del: (...keys: string[]) => (queued.push(() => this.del(...keys)), tx),
      sadd: (key: string, ...members: string[]) => (
        queued.push(() => this.sadd(key, ...members)),
        tx
      ),
      exec: async () => {
        const out: unknown[] = [];
        for (const run of queued) out.push(await run());
        return out;
      },
    };
    return tx;
  }

  async incr(key: string): Promise<number> {
    this.calls.push('incr');
    const next = Number(this.strings.get(key) ?? 0) + 1;
    this.strings.set(key, String(next));
    return next;
  }

  async eval(_script: string, keys: string[], args: string[]): Promise<unknown> {
    this.calls.push('eval');
    const [key] = keys;
    if (key === 'ks:wa:creds') {
      // REMOVE_CREDENTIAL_LUA: -1 not in the set, 0 refused as the last one,
      // 1 removed with its keys and the session epoch (the last key) bumped.
      const [, ...owned] = keys;
      const set = this.sets.get(key);
      if (!set?.has(args[0])) return -1;
      if (args[1] !== '1' && set.size <= 1) return 0;
      set.delete(args[0]);
      const epoch = owned.length > 3 ? owned.pop() : undefined;
      await this.del(...owned);
      if (epoch) await this.incr(epoch);
      return 1;
    }
    if (key === 'diary:recovery') {
      const exists = this.strings.has(key);
      if (args.length === 3) {
        // INIT_LUA
        if (exists) return 0;
        this.strings.set(key, args[2]);
        this.hash(keys[1]).set(args[0], args[1]);
        return 1;
      }
      // LINK_LUA
      if (!exists) return -1;
      const wraps = this.hash(keys[1]);
      if (wraps.has(args[0])) return 0;
      wraps.set(args[0], args[1]);
      return 1;
    }
    if (key === 'diary:rev') {
      // SAVE_LUA
      const [day, base, body, index] = args;
      const cur = Number(this.hashes.get(key)?.get(day) ?? '0');
      if (cur !== Number(base)) return [0, cur];
      this.hash(key).set(day, String(cur + 1));
      this.hash(keys[1]).set(day, body);
      this.hash(keys[2]).set(day, index);
      return [1, cur + 1];
    }
    if (!key.startsWith('ks:wa:ctr:') || !this.counterAdvances) {
      throw new Error(`fake redis: no script emulation for ${key}`);
    }
    // BUMP_COUNTER_LUA: 1 advanced and stored, 0 regressed, -1 non-numeric.
    const current = Number(this.strings.get(key) ?? args[1]);
    const next = Number(args[0]);
    if (!Number.isFinite(current) || !Number.isFinite(next)) return -1;
    if (!this.counterAdvances(current, next)) return 0;
    this.strings.set(key, String(next));
    return 1;
  }
}
