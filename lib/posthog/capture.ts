// Server-only writers to PostHog's capture API batch endpoint: the analytics
// dashboard's verdicts on visitors as person properties, and the site's own
// page view of each reader (proxy.ts), which counts readers whose browser never
// runs the page script. Both use the public project token (public by design:
// anyone can send events with it), never the personal key. A page is right
// without these writes, so a failure is logged and the next load tries again.
import { getTrustedIP } from '@/lib/request';
import { redis } from '@/lib/redis';

export type PersonUpdate = { id: string; set: Record<string, string> };

/** PostHog Cloud US ingestion, where next.config.mjs sends `/mx`. */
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

/** Headers as the proxy's request carries them. */
type HeaderSource = { get(name: string): string | null };

export type ServerPageview = {
  /** The reader's visitor id (lib/visitor-id.ts). */
  id: string;
  /** True when this request issued the id. */
  firstLoad: boolean;
  /** The page's full URL. */
  url: string;
  headers: HeaderSource;
};

const PAGEVIEW_TIMEOUT_MS = 2000;

/** User agents that are not a person reading: crawlers, previews, scripts. */
const NOT_A_READER =
  /bot|crawl|spider|headless|curl|wget|python|scrapy|httpclient|preview|facebookexternalhit|whatsapp/i;

/** Page views one address (an IPv6 /64) may send in a UTC hour; past it, a flood, not a reader. */
const HOURLY_CAP = 120;
// @upstash/redis has no timeout of its own and retries: a slow Redis must not
// hold the proxy's background work past this.
const CAP_WAIT_MS = 1000;

/** Longest header text sent; a header is the client's to fill. */
const TEXT_MAX = 2000;

/** Vercel's headers about the reader, by the property each becomes. */
const EDGE_HEADERS = {
  edge_city: 'x-vercel-ip-city',
  edge_region: 'x-vercel-ip-country-region',
  edge_country: 'x-vercel-ip-country',
  edge_postal: 'x-vercel-ip-postal-code',
  edge_lat: 'x-vercel-ip-latitude',
  edge_lon: 'x-vercel-ip-longitude',
  edge_tz: 'x-vercel-ip-timezone',
} as const;

const cut = (value: string) => value.slice(0, TEXT_MAX);

function decoded(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** The referrer and its host as posthog-js names them, `$direct` for none. */
function referrerOf(referer: string | null): [string, string] {
  if (!referer) return ['$direct', '$direct'];
  try {
    return [cut(referer), new URL(referer).hostname];
  } catch {
    return [cut(referer), '$direct'];
  }
}

/**
 * Who `ip` counts as against the cap: an IPv4 address itself; an IPv6 one by
 * its /64, since a single connection is handed a whole /64 and may send from
 * any address in it. An IPv4-mapped IPv6 address counts as its IPv4 one.
 */
function capHolder(ip: string): string {
  if (!ip.includes(':')) return ip;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1];
  const [head, tail] = ip.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  // `::` stands for as many zero groups as the eight need; none for a malformed one.
  const zeros = Math.max(0, 8 - left.length - right.length);
  const groups =
    tail === undefined ? left : [...left, ...Array<string>(zeros).fill('0'), ...right];
  const prefix = groups.slice(0, 4).map((group) => parseInt(group, 16).toString(16));
  return `${prefix.join(':')}::/64`;
}

type CapStore = {
  incr(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<unknown>;
};

/**
 * False once `ip` has sent more than HOURLY_CAP page views this UTC hour.
 * True without Redis, or when it fails or takes longer than a second: a lost
 * count is better than a lost reader.
 */
async function underCap(ip: string): Promise<boolean> {
  const store = redis as CapStore | null;
  if (!store) return true;
  const key = `visitors:spv:${capHolder(ip)}:${new Date().toISOString().slice(0, 13)}`;
  const timeout = Promise.withResolvers<'timeout'>();
  const timer = setTimeout(() => timeout.resolve('timeout'), CAP_WAIT_MS);
  try {
    const counted = async () => {
      const n = await store.incr(key);
      // Fixed window: the expiry is set when the hour's count starts.
      if (n === 1) await store.expire(key, 3600);
      return n;
    };
    const n = await Promise.race([counted(), timeout.promise]);
    if (n === 'timeout') {
      console.error('analytics: server page view cap not checked (timeout)');
      return true;
    }
    return n <= HOURLY_CAP;
  } catch (err) {
    console.error(
      `analytics: server page view cap not checked (${err instanceof Error ? err.name : 'error'})`
    );
    return true;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Sends the site's own `server_pageview` for one page load, with what the
 * edge knows about the reader. The address is the platform's
 * `x-vercel-forwarded-for` only; a client can write `x-forwarded-for`. Skips
 * crawlers, scripts and floods. Never throws: it runs after the page is sent.
 */
export async function captureServerPageview(view: ServerPageview): Promise<void> {
  const token = process.env.NEXT_PUBLIC_POSTHOG_KEY;
  const ua = view.headers.get('user-agent') ?? '';
  if (!token || !ua || NOT_A_READER.test(ua)) return;
  const trusted = getTrustedIP(view).split(',')[0].trim();
  const ip = trusted === 'unknown' ? null : trusted;
  if (!(await underCap(ip ?? 'unknown'))) return;

  const edge: Record<string, string> = {};
  for (const [name, header] of Object.entries(EDGE_HEADERS)) {
    const value = view.headers.get(header);
    if (value) edge[name] = cut(name === 'edge_city' ? decoded(value) : value);
  }
  const url = new URL(view.url);
  const [referrer, referringDomain] = referrerOf(view.headers.get('referer'));
  const language = view.headers.get('accept-language');
  const ja4 = view.headers.get('x-vercel-ja4-digest');
  const properties = {
    distinct_id: view.id,
    $current_url: cut(view.url),
    $pathname: cut(url.pathname),
    $host: url.host,
    $referrer: referrer,
    $referring_domain: referringDomain,
    // Without the reader's address PostHog would place them at this server.
    ...(ip ? { $ip: ip } : { $geoip_disable: true }),
    $raw_user_agent: cut(ua),
    $lib: 'site-edge',
    ...(language ? { accept_language: cut(language) } : {}),
    sec_fetch_user: view.headers.get('sec-fetch-user') === '?1',
    first_load: view.firstLoad,
    ...edge,
    ...(ja4 ? { tls_ja4: cut(ja4) } : {}),
    $set: edge,
  };
  try {
    const res = await fetch(BATCH_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: token,
        batch: [{ event: 'server_pageview', properties }],
      }),
      cache: 'no-store',
      signal: AbortSignal.timeout(PAGEVIEW_TIMEOUT_MS),
    });
    if (!res.ok)
      console.error(`analytics: server page view not sent (HTTP ${res.status})`);
  } catch (err) {
    // The error's name only: a message may carry the request.
    console.error(
      `analytics: server page view not sent (${err instanceof Error ? err.name : 'unknown'})`
    );
  }
}
