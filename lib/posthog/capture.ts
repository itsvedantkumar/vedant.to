// Server-only writer for the analytics dashboard: saves its verdicts on
// visitors as PostHog person properties through the capture API's batch
// endpoint. It uses the public project token (public by design: anyone can send
// events with it), never the personal key. The page is right without these
// writes, so a failure is logged and the next load tries again.

export type PersonUpdate = { id: string; set: Record<string, string> };

/** PostHog Cloud US ingestion, where next.config.mjs sends `/ingest`. */
const BATCH_URL = 'https://us.i.posthog.com/batch/';

const TIMEOUT_MS = 5000;

/**
 * One `$set` event per visitor, in one request. `$geoip_disable` keeps the
 * server's own location off the person; `$lib` tells PostHog's bot filter these
 * come from the site's server, not a browser. True when PostHog took them.
 */
export async function setPersonProperties(updates: PersonUpdate[]): Promise<boolean> {
  const token = process.env.NEXT_PUBLIC_POSTHOG_KEY;
  if (!token || updates.length === 0) return false;
  try {
    const res = await fetch(BATCH_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: token,
        batch: updates.map(({ id, set }) => ({
          event: '$set',
          properties: {
            distinct_id: id,
            $set: set,
            $geoip_disable: true,
            $lib: 'site-server',
          },
        })),
      }),
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.ok) return true;
    console.error(`analytics: labels not saved (HTTP ${res.status})`);
  } catch (err) {
    // The error's name only: a message may carry the request.
    console.error(
      `analytics: labels not saved (${err instanceof Error ? err.name : 'unknown'})`
    );
  }
  return false;
}
