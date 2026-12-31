/** The diary locks itself after this long without a key, click, scroll or touch. */
export const IDLE_LOCK_MS = 15 * 60_000;

/** How often the page checks; the lock lands at most this late. */
export const IDLE_CHECK_MS = 15_000;

export function idleExpired(lastActivity: number, now: number): boolean {
  return now - lastActivity >= IDLE_LOCK_MS;
}

/**
 * Watches an open page: any key, click, scroll or touch counts as activity
 * and moves `lastActivity`; IDLE_LOCK_MS without any calls `onIdle`, unless
 * `busy`. Timers stop while the machine sleeps, so input checks the limit
 * before it counts: what arrives past it locks the page. Coming back to the
 * page checks too, and calls `onReturn` only when the page stays open, so
 * nothing asks for the session beside the lock that ends it. Returns what
 * ends the watch.
 */
export function watchIdle({
  win,
  doc,
  lastActivity,
  busy,
  onIdle,
  onReturn,
}: {
  win: EventTarget;
  doc: EventTarget & Pick<Document, 'visibilityState'>;
  lastActivity: { current: number };
  busy: () => boolean;
  onIdle: () => void;
  onReturn: () => void;
}): () => void {
  /** Locks a page idle past the limit; whether it did. */
  const check = (): boolean => {
    const idle = !busy() && idleExpired(lastActivity.current, Date.now());
    if (idle) onIdle();
    return idle;
  };
  const touch = () => {
    if (!check()) lastActivity.current = Date.now();
  };
  const onVisible = () => {
    if (doc.visibilityState === 'visible' && !check()) onReturn();
  };
  const events = ['keydown', 'pointerdown', 'wheel', 'touchstart', 'input'];
  for (const e of events)
    win.addEventListener(e, touch, { capture: true, passive: true });
  const timer = setInterval(check, IDLE_CHECK_MS);
  doc.addEventListener('visibilitychange', onVisible);
  return () => {
    for (const e of events) win.removeEventListener(e, touch, { capture: true });
    clearInterval(timer);
    doc.removeEventListener('visibilitychange', onVisible);
  };
}
