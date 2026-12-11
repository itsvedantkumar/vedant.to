// FakeRedis (tests/helpers/fake-upstash.ts) plus the diary passkey scripts of
// lib/diary/credentials.ts, emulated by their documented contracts and
// matched by their text. tests/integration/diary-credentials.test.ts runs the
// real scripts against redis-server.
import { FakeRedis } from '@/tests/helpers/fake-upstash';

export class FakeDiaryRedis extends FakeRedis {
  override async eval(script: string, keys: string[], args: string[]): Promise<unknown> {
    // Dynamic for the reason FakeRedis gives: a static import would load the
    // real Redis client before the test stubs @/lib/redis.
    const creds = await import('@/lib/diary/credentials');
    const field = (name: string) => this.hashes.get(keys[1])?.get(name);
    switch (script) {
      case creds.SAVE_CREDENTIAL_LUA: {
        this.calls.push('eval');
        const [id, value, counter, first, max, cid] = args;
        if (first === '1') {
          if ((await this.exists(...keys.slice(3, 7))) > 0) return -1;
          await this.del(keys[0], keys[1], keys[2]);
        }
        if ((this.hashes.get(keys[0])?.size ?? 0) >= Number(max)) return -2;
        if (this.hashes.get(keys[0])?.has(id)) return 0;
        this.hsetRaw(keys[0], id, value);
        this.hashes.get(keys[1])?.delete(`u:${id}`);
        this.hashes.get(keys[1])?.delete(`s:${id}`);
        this.hsetRaw(keys[1], `c:${id}`, counter);
        this.hsetRaw(keys[2], cid, id);
        return 1;
      }
      case creds.USE_CREDENTIAL_LUA: {
        this.calls.push('eval');
        const [id, next, now, cid] = args;
        if (!this.hashes.get(keys[0])?.has(id)) return -2;
        if (field(`s:${id}`) !== undefined) return -3;
        const cur = Number(field(`c:${id}`));
        const n = Number(next);
        if (!Number.isFinite(cur) || !Number.isFinite(n)) return -1;
        if ((n > 0 || cur > 0) && n <= cur) {
          this.hsetRaw(keys[1], `s:${id}`, '1');
          this.hashes.get(keys[2])?.delete(cid);
          return 0;
        }
        this.hsetRaw(keys[1], `c:${id}`, next);
        this.hsetRaw(keys[1], `u:${id}`, now);
        return 1;
      }
      case creds.REMOVE_CREDENTIAL_LUA: {
        this.calls.push('eval');
        const [id, cid] = args;
        if (!this.hashes.get(keys[0])?.has(id)) return -1;
        const wraps = this.hashes.get(keys[2]);
        const current = this.hashes.get(keys[3]);
        if (wraps?.has(cid) && current?.has(cid)) {
          const others = [...current.keys()].filter((c) => c !== cid && wraps.has(c));
          if (others.length === 0) return 0;
        }
        await this.hdel(keys[0], id);
        await this.hdel(keys[1], `c:${id}`, `u:${id}`, `s:${id}`);
        await this.hdel(keys[2], cid);
        await this.hdel(keys[3], cid);
        return 1;
      }
      default:
        return super.eval(script, keys, args);
    }
  }
}
