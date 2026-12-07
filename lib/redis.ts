import { Redis } from '@upstash/redis';
import { redisEnv, redisHalfConfigured } from '@/lib/env';

// Log, never throw: every module that touches Redis imports this, and a
// module-scope throw on a half-set or malformed env pair would 500 each of
// those routes. Callers all handle `null` (they degrade, or fail closed in
// production where that is the safe answer).
//
// Explicit credentials rather than Redis.fromEnv(): same two variables, but
// they arrive already validated by lib/env.ts (a URL that is a URL, a non-empty
// token) instead of being re-read raw from process.env inside the client.
function client(): Redis | null {
  try {
    if (redisHalfConfigured()) {
      console.error(
        'Upstash misconfigured: set both UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN or neither — Redis disabled'
      );
      return null;
    }
    const upstash = redisEnv();
    return upstash ? new Redis({ url: upstash.url, token: upstash.token }) : null;
  } catch (err) {
    // lib/env.ts names the variable and the rule it broke, never the value.
    const reason = err instanceof Error ? err.message : String(err);
    console.error(`Upstash misconfigured: ${reason} — Redis disabled`);
    return null;
  }
}

export const redis = client();
