// The "right now" card's refresh, apart from React so it can be tested: once a
// minute and when the tab comes back into view, never while it is hidden, so an
// open laptop does not spend the PostHog query budget.
import type { LiveView } from '@/lib/dashboard/page-titles';

export const LIVE_URL = '/api/dashboard/analytics/live';
export const REFRESH_MS = 60_000;

/** New numbers, or a failed refresh: that carries no view, so the card keeps its last numbers. */
export type LiveUpdate = { stale: false; view: LiveView } | { stale: true };

export type LivePoll = {
  /** Counts the owner's own visitors too (`?me=1`), as the page around it does. */
  mine: boolean;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  isVisible: () => boolean;
  /** Calls `listener` on each visibility change; returns the unsubscribe. */
  watchVisibility: (listener: () => void) => () => void;
  onUpdate: (update: LiveUpdate) => void;
};

/** Starts refreshing; returns the stop, after which nothing is asked or reported. */
export function pollLive({
  mine,
  fetch,
  isVisible,
  watchVisibility,
  onUpdate,
}: LivePoll) {
  const url = mine ? `${LIVE_URL}?me=1` : LIVE_URL;
  let running = true;
  async function refresh() {
    if (!isVisible()) return;
    let update: LiveUpdate;
    try {
      const res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) throw new Error(`live route answered ${res.status}`);
      // A signed-out tab gets the sign-in page: not JSON, so a failure too.
      update = { stale: false, view: (await res.json()) as LiveView };
    } catch {
      update = { stale: true };
    }
    if (running) onUpdate(update);
  }
  const timer = setInterval(refresh, REFRESH_MS);
  const unwatch = watchVisibility(refresh);
  return () => {
    running = false;
    clearInterval(timer);
    unwatch();
  };
}
