// An in-memory stand-in for the Upstash client, for route tests that run in
// the default suite (and on the Vercel build, where redis-server does not
// exist). Values JSON round-trip the way Upstash's do, GETDEL is atomic, and
// the Lua scripts the routes reach are emulated by their documented contracts:
//
//   ks:wa:ctr:*     the WebAuthn signature-counter CAS, by the store's own
//                   counterAdvances()
//   ks:wa:creds     the credential removal
//   ks:wa:cred:*    the metadata write, refused for a passkey not in the set
//   diary:*         INIT_LUA, LINK_LUA, ADD_ENTRY_LUA (with its photos),
//                   DELETE_ENTRY_LUA, ADD_PHOTO_LUA, DROP_PHOTO_LUA,
//                   PURGE_PHOTOS_LUA, ADD_AGENT_LUA, KEEP_AGENT_LUA,
//                   REMOVE_AGENT_LUA and READ_FIELDS_LUA, matched by their
//                   text in lib/diary/store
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

type Bound = number | string;

/** A ZRANGE BYSCORE bound: a number, `+inf`/`-inf`, or `(x` for exclusive. */
function bound(b: Bound): { value: number; open: boolean } {
  if (typeof b === 'number') return { value: b, open: false };
  if (b === '+inf') return { value: Infinity, open: false };
  if (b === '-inf') return { value: -Infinity, open: false };
  const open = b.startsWith('(');
  return { value: Number(open ? b.slice(1) : b), open };
}

export class FakeRedis {
  strings = new Map<string, string>();
  sets = new Map<string, Set<string>>();
  hashes = new Map<string, Map<string, string>>();
  zsets = new Map<string, Map<string, number>>();
  /** Bound after the WebAuthn store loads: the counter script's rule, from the store itself. */
  counterAdvances: ((current: number, next: number) => boolean) | null = null;
  /** Every command name, in order; tests assert on what a refused request did NOT do. */
  calls: string[] = [];

  reset(): void {
    this.strings.clear();
    this.sets.clear();
    this.hashes.clear();
    this.zsets.clear();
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
      if (
        this.strings.delete(k) ||
        this.sets.delete(k) ||
        this.hashes.delete(k) ||
        this.zsets.delete(k)
      )
        n++;
    }
    return n;
  }

  async exists(...keys: string[]): Promise<number> {
    this.calls.push('exists');
    return keys.filter(
      (k) =>
        this.strings.has(k) || this.sets.has(k) || this.hashes.has(k) || this.zsets.has(k)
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

  async sismember(key: string, member: string): Promise<number> {
    this.calls.push('sismember');
    return this.sets.get(key)?.has(member) ? 1 : 0;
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

  async hexists(key: string, field: string): Promise<number> {
    this.calls.push('hexists');
    return this.hashes.get(key)?.has(field) ? 1 : 0;
  }

  /** Upstash answers null when no field exists, else every field, missing ones null. */
  async hmget(key: string, ...fields: string[]): Promise<Record<string, Json> | null> {
    this.calls.push('hmget');
    const hash = this.hashes.get(key);
    const out: Record<string, Json> = {};
    let found = false;
    for (const f of fields) {
      const raw = hash?.get(f);
      found ||= raw !== undefined;
      out[f] = raw === undefined ? null : deserialize(raw);
    }
    return found ? out : null;
  }

  async hgetall(key: string): Promise<Record<string, Json> | null> {
    this.calls.push('hgetall');
    const hash = this.hashes.get(key);
    if (!hash || hash.size === 0) return null;
    return Object.fromEntries([...hash].map(([f, raw]) => [f, deserialize(raw)]));
  }

  async hkeys(key: string): Promise<string[]> {
    this.calls.push('hkeys');
    return [...(this.hashes.get(key)?.keys() ?? [])];
  }

  async hset(key: string, values: Record<string, Json>): Promise<number> {
    this.calls.push('hset');
    const hash = this.hash(key);
    let added = 0;
    for (const [f, v] of Object.entries(values)) {
      if (!hash.has(f)) added++;
      hash.set(f, typeof v === 'string' ? v : JSON.stringify(v));
    }
    return added;
  }

  async hdel(key: string, ...fields: string[]): Promise<number> {
    this.calls.push('hdel');
    const hash = this.hashes.get(key);
    if (!hash) return 0;
    const n = fields.filter((f) => hash.delete(f)).length;
    if (hash.size === 0) this.hashes.delete(key);
    return n;
  }

  /** Raw string writes, as a Lua script's HSET makes them. */
  hsetRaw(key: string, field: string, raw: string): void {
    this.hash(key).set(field, raw);
  }

  /** A Lua script's HDEL: not a client command, so not in `calls`. */
  private hdelRaw(key: string, field: string): void {
    const hash = this.hashes.get(key);
    hash?.delete(field);
    if (hash?.size === 0) this.hashes.delete(key);
  }

  /** A Lua script's ZREM. */
  private zrem(key: string, member: string): void {
    const zset = this.zsets.get(key);
    zset?.delete(member);
    if (zset?.size === 0) this.zsets.delete(key);
  }

  async zscore(key: string, member: string): Promise<number | null> {
    this.calls.push('zscore');
    return this.zsets.get(key)?.get(member) ?? null;
  }

  /**
   * ZRANGE BYSCORE only: with `rev`, `start` is the max and `stop` the min.
   * `withScores` answers `[member, score, member, score, …]`, as Upstash does.
   */
  async zrange(
    key: string,
    start: Bound,
    stop: Bound,
    opts: {
      byScore: true;
      rev?: boolean;
      offset?: number;
      count?: number;
      withScores?: boolean;
    }
  ): Promise<(string | number)[]> {
    this.calls.push('zrange');
    const lo = bound(opts.rev ? stop : start);
    const hi = bound(opts.rev ? start : stop);
    const inRange = (s: number) =>
      (lo.open ? s > lo.value : s >= lo.value) &&
      (hi.open ? s < hi.value : s <= hi.value);
    const pairs = [...(this.zsets.get(key) ?? [])]
      .filter(([, s]) => inRange(s))
      .sort(([am, as], [bm, bs]) => as - bs || (am < bm ? -1 : am > bm ? 1 : 0));
    if (opts.rev) pairs.reverse();
    const offset = opts.offset ?? 0;
    const page = pairs.slice(
      offset,
      opts.count === undefined ? undefined : offset + opts.count
    );
    return opts.withScores ? page.flat() : page.map(([m]) => m);
  }

  /** One score per member, null for a member not in the set (or no set at all). */
  async zmscore(key: string, members: string[]): Promise<(number | null)[]> {
    this.calls.push('zmscore');
    const zset = this.zsets.get(key);
    return members.map((m) => zset?.get(m) ?? null);
  }

  /** Queued reads answered in order on exec(), as a pipeline is. */
  pipeline() {
    const queued: (() => Promise<unknown>)[] = [];
    const p = {
      hmget: (key: string, ...fields: string[]) => (
        queued.push(() => this.hmget(key, ...fields)),
        p
      ),
      zmscore: (key: string, members: string[]) => (
        queued.push(() => this.zmscore(key, members)),
        p
      ),
      exec: async () => {
        const out: unknown[] = [];
        for (const run of queued) out.push(await run());
        return out;
      },
    };
    return p;
  }

  /** Queued commands applied back to back on exec(), as MULTI/EXEC does. */
  multi() {
    const queued: (() => Promise<unknown>)[] = [];
    const tx = {
      set: (key: string, value: Json) => (queued.push(() => this.set(key, value)), tx),
      del: (...keys: string[]) => (queued.push(() => this.del(...keys)), tx),
      incr: (key: string) => (queued.push(() => this.incr(key)), tx),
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

  async eval(script: string, keys: string[], args: string[]): Promise<unknown> {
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
    if (key.startsWith('ks:wa:cred:') && keys.length > 2) {
      // SAVE_CREDENTIAL_LUA: -1 session revoked, 0 a session's first, 1 saved.
      const [, set, ctr, susp, epoch] = keys;
      const [id, record, counter, sessionEpoch] = args;
      if (sessionEpoch !== '') {
        if ((this.strings.get(epoch) ?? '0') !== sessionEpoch) return -1;
        if (!this.sets.get(set)?.size) return 0;
      }
      this.strings.set(key, record);
      this.strings.set(ctr, counter);
      this.strings.delete(susp);
      this.sets.set(set, (this.sets.get(set) ?? new Set<string>()).add(id));
      return 1;
    }
    if (key.startsWith('ks:wa:cred:')) {
      // UPDATE_CREDENTIAL_LUA: 0 not in the set, 1 written.
      if (!this.sets.get(keys[1])?.has(args[0])) return 0;
      this.strings.set(key, args[1]);
      return 1;
    }
    if (key.startsWith('ks:wa:ctr:') && this.counterAdvances) {
      // BUMP_COUNTER_LUA: 1 advanced and stored, 0 regressed, -1 non-numeric.
      const current = Number(this.strings.get(key) ?? args[1]);
      const next = Number(args[0]);
      if (!Number.isFinite(current) || !Number.isFinite(next)) return -1;
      if (!this.counterAdvances(current, next)) return 0;
      this.strings.set(key, String(next));
      return 1;
    }
    return this.diaryScript(script, keys, args);
  }

  private async diaryScript(script: string, keys: string[], args: string[]) {
    // Dynamic: test files import this fake before they stub @/lib/redis, and a
    // static import would load the store (and the real client) ahead of the
    // stub. By the first eval the stub is in place and the store is loaded.
    const diary = await import('@/lib/diary/store');
    const diaryExists = () => this.strings.has(keys[0]);
    switch (script) {
      case diary.INIT_LUA: {
        const [recovery, wraps, timeline, manage, cids] = keys;
        if (
          diaryExists() ||
          this.hashes.has(wraps) ||
          this.zsets.has(timeline) ||
          this.strings.has(manage)
        ) {
          return 0;
        }
        if (!this.hashes.get(cids)?.has(args[0])) return -1;
        this.strings.set(recovery, args[2]);
        const hash = this.hash(wraps);
        if (!hash.has(args[0])) hash.set(args[0], args[1]);
        this.strings.set(manage, args[3]);
        return 1;
      }
      case diary.LINK_LUA: {
        if (!diaryExists()) return -1;
        if (!this.hashes.get(keys[2])?.has(args[0])) return -2;
        const wraps = this.hash(keys[1]);
        if (wraps.has(args[0])) return 0;
        wraps.set(args[0], args[1]);
        return 1;
      }
      case diary.ADD_ENTRY_LUA: {
        const [id, open, a, max, bytesMax, nudge, since, agent, ...photoIds] = args;
        const [, , , , photosKey, pendingKey, entryPhotosKey, agentsKey] = keys;
        if (!diaryExists()) return -1;
        if (agent !== '' && !this.hashes.get(agentsKey)?.has(agent)) return -5;
        const timeline = this.zsets.get(keys[2]) ?? new Map<string, number>();
        if (timeline.size >= Number(max)) return -2;
        const bytes = Number(this.strings.get(keys[3]) ?? 0);
        if (bytes + Buffer.byteLength(open) > Number(bytesMax)) return -2;
        const entries = this.hash(keys[1]);
        if (entries.has(id)) return 0;
        const taken = new Set(timeline.values());
        let at = Number(a);
        while (taken.has(at)) at++;
        if (at > Number(a) + Number(nudge)) return -3;
        if (new Set(photoIds).size !== photoIds.length) return -4;
        const pending = this.zsets.get(pendingKey);
        for (const photo of photoIds) {
          const score = pending?.get(photo);
          const raw = this.hashes.get(photosKey)?.get(photo);
          if (score === undefined || score < Number(since)) return -4;
          if (raw === undefined || JSON.parse(raw).e !== null) return -4;
        }
        const value = `${open},"a":${at}}`;
        entries.set(id, value);
        timeline.set(id, at);
        this.zsets.set(keys[2], timeline);
        this.strings.set(keys[3], String(bytes + Buffer.byteLength(value)));
        for (const photo of photoIds) {
          const records = this.hash(photosKey);
          records.set(
            photo,
            JSON.stringify({ ...JSON.parse(records.get(photo)!), e: id })
          );
          this.zrem(pendingKey, photo);
        }
        if (photoIds.length > 0) this.hash(entryPhotosKey).set(id, photoIds.join(' '));
        return 1;
      }
      case diary.DELETE_ENTRY_LUA: {
        const [entriesKey, timelineKey, bytesKey, entryPhotosKey, trashKey] = keys;
        const [, , , , , photosKey, photoBytesKey, trashBytesKey] = keys;
        this.zrem(timelineKey, args[0]);
        const entries = this.hashes.get(entriesKey);
        const value = entries?.get(args[0]);
        if (value === undefined) return 0;
        entries?.delete(args[0]);
        if (entries?.size === 0) this.hashes.delete(entriesKey);
        const bytes = Number(this.strings.get(bytesKey) ?? 0);
        this.strings.set(bytesKey, String(bytes - Buffer.byteLength(String(value))));
        const photos = this.hashes.get(entryPhotosKey)?.get(args[0]);
        if (photos !== undefined) {
          const trash = this.zsets.get(trashKey) ?? new Map<string, number>();
          for (const photo of photos.split(' ')) {
            trash.set(photo, Number(args[1]));
            const raw = this.hashes.get(photosKey)?.get(photo);
            if (raw === undefined) continue;
            const b = Number(JSON.parse(raw).b);
            this.strings.set(
              photoBytesKey,
              String(Number(this.strings.get(photoBytesKey) ?? 0) - b)
            );
            this.strings.set(
              trashBytesKey,
              String(Number(this.strings.get(trashBytesKey) ?? 0) + b)
            );
          }
          this.zsets.set(trashKey, trash);
          this.hdelRaw(entryPhotosKey, args[0]);
        }
        return 1;
      }
      case diary.ADD_PHOTO_LUA: {
        const [id, record, at, size, max, budgetMax, windowStart, , agent] = args;
        const [, photosKey, pendingKey, bytesKey, budgetKey, agentsKey] = keys;
        if (!diaryExists()) return -1;
        if (agent !== '' && !this.hashes.get(agentsKey)?.has(agent)) return -4;
        const bytes = Number(this.strings.get(bytesKey) ?? 0);
        if (bytes + Number(size) > Number(max)) return -2;
        const budget = this.zsets.get(budgetKey) ?? new Map<string, number>();
        for (const [spent, when] of budget) {
          if (when <= Number(windowStart)) budget.delete(spent);
        }
        let used = 0;
        for (const spent of budget.keys()) used += Number(spent.split(':')[1]);
        if (used + Number(size) > Number(budgetMax)) return -3;
        const records = this.hash(photosKey);
        if (records.has(id)) return 0;
        records.set(id, record);
        const pending = this.zsets.get(pendingKey) ?? new Map<string, number>();
        pending.set(id, Number(at));
        this.zsets.set(pendingKey, pending);
        this.strings.set(bytesKey, String(bytes + Number(size)));
        budget.set(`${id}:${size}`, Number(at));
        this.zsets.set(budgetKey, budget);
        return 1;
      }
      case diary.DROP_PHOTO_LUA: {
        const [photosKey, pendingKey, bytesKey, budgetKey] = keys;
        const [id] = args;
        const raw = this.hashes.get(photosKey)?.get(id);
        if (raw === undefined || !raw.startsWith('{"v":1,"e":null')) return 0;
        if (!this.zsets.get(pendingKey)?.has(id)) return 0;
        const size = /"b":(\d+)/.exec(raw)?.[1];
        if (size === undefined || !this.zsets.get(budgetKey)?.has(`${id}:${size}`))
          return 0;
        this.zrem(budgetKey, `${id}:${size}`);
        this.hdelRaw(photosKey, id);
        this.zrem(pendingKey, id);
        const bytes = Number(this.strings.get(bytesKey) ?? 0);
        this.strings.set(bytesKey, String(bytes - Number(size)));
        return 1;
      }
      case diary.PURGE_PHOTOS_LUA: {
        const [photosKey, pendingKey, trashKey, bytesKey, trashBytesKey] = keys;
        const [pendingBefore, trashBefore, ...ids] = args;
        let n = 0;
        for (const id of ids) {
          const pending = this.zsets.get(pendingKey)?.get(id);
          const trashed = this.zsets.get(trashKey)?.get(id);
          const stalePending = pending !== undefined && pending < Number(pendingBefore);
          const stale =
            stalePending || (trashed !== undefined && trashed < Number(trashBefore));
          if (!stale) continue;
          const raw = this.hashes.get(photosKey)?.get(id);
          if (raw !== undefined) {
            const counter = stalePending ? bytesKey : trashBytesKey;
            const bytes = Number(this.strings.get(counter) ?? 0);
            this.strings.set(counter, String(bytes - JSON.parse(raw).b));
            this.hdelRaw(photosKey, id);
          }
          this.zrem(pendingKey, id);
          this.zrem(trashKey, id);
          n++;
        }
        return n;
      }
      case diary.ADD_AGENT_LUA: {
        const [id, record, max, cid] = args;
        if (!diaryExists()) return -1;
        if (!this.hashes.get(keys[2])?.has(cid)) return -3;
        const agents = this.hash(keys[1]);
        if (agents.size >= Number(max)) return -2;
        if (agents.has(id)) return 0;
        agents.set(id, record);
        return 1;
      }
      case diary.KEEP_AGENT_LUA: {
        const [id, cutoff, , now] = args;
        if (!this.hashes.get(keys[0])?.has(id)) return 0;
        const last = this.agentLastActive(keys, args);
        if (last < Number(cutoff)) {
          this.removeAgentFields(keys, id);
          return -1;
        }
        this.hash(keys[2]).set(id, now);
        return Math.max(last, Number(now));
      }
      case diary.REMOVE_AGENT_LUA: {
        const [id, cutoff] = args;
        if (!this.hashes.get(keys[0])?.has(id)) return 0;
        if (cutoff !== undefined && this.agentLastActive(keys, args) >= Number(cutoff)) {
          return -1;
        }
        return this.removeAgentFields(keys, id);
      }
      case diary.READ_FIELDS_LUA: {
        const [max, ...fields] = args;
        const out: Json[] = [];
        let bytes = 0;
        for (const field of fields) {
          const raw = this.hashes.get(keys[0])?.get(field);
          const size = Buffer.byteLength(raw ?? '');
          bytes += size;
          if (raw !== undefined && bytes > Number(max) && bytes > size) break;
          out.push(raw === undefined ? null : deserialize(raw));
        }
        return out;
      }
      default:
        throw new Error(`fake redis: no script emulation for ${keys.join(' ')}`);
    }
  }

  /** KEEP_AGENT_LUA and REMOVE_AGENT_LUA's lastActive(). */
  private agentLastActive([, usedKey, keptKey]: string[], [id, , at]: string[]): number {
    return Math.max(
      Number(at),
      Number(this.hashes.get(usedKey)?.get(id) ?? 0),
      Number(this.hashes.get(keptKey)?.get(id) ?? 0)
    );
  }

  /** Their remove(): 1 when the connection was there, else 0. */
  private removeAgentFields(keys: string[], id: string): number {
    const had = this.hashes.get(keys[0])?.has(id) ? 1 : 0;
    for (const key of keys) this.hdelRaw(key, id);
    return had;
  }
}
