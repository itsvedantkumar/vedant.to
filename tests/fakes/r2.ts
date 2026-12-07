// Stands in for @/lib/r2: `r2` is whatever client the test installs (null for
// "R2 not configured").
export let r2: unknown = null;

export function setR2(client: unknown): void {
  r2 = client;
}
