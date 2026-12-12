// Stands in for @/lib/mirror: `mirror` is whatever storage the test installs
// (null for "mirror not configured").
export let mirror: unknown = null;

export function setMirror(storage: unknown): void {
  mirror = storage;
}
