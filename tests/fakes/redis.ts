// Stands in for @/lib/redis: `redis` is whatever client the test installs.
// Install it before importing code that builds limiters at load time.
export let redis: unknown = null;

export function setRedis(client: unknown): void {
  redis = client;
}
