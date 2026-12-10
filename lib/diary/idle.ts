/** The diary locks itself after this long without a key, click, scroll or touch. */
export const IDLE_LOCK_MS = 15 * 60_000;

/** How often the page checks; the lock lands at most this late. */
export const IDLE_CHECK_MS = 15_000;

export function idleExpired(lastActivity: number, now: number): boolean {
  return now - lastActivity >= IDLE_LOCK_MS;
}
