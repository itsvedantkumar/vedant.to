// Everything known about one visitor, for its page: who they are and which
// other ids are the same person, every person property grouped by what it
// describes, where each source puts their address (PostHog's GeoIP,
// proxycheck's answer stored at the visit, Vercel's edge) with a map link, who
// owns each address, every address they used, their TLS fingerprints, and
// each visit. The read over the range runs beside it for the links; its
// failure costs only those.
import { runHogQL, type PostHogQueryEnv } from '@/lib/posthog/query';
import type { AnalyticsRange } from '@/lib/validation';
import { sourceOf, visitorName } from '@/lib/visitors/labels';
import type { LinkWhy } from '@/lib/visitors/links';
import type { Network } from '@/lib/visitors/network';
import {
  ADDRESSES_SQL,
  JA4_SQL,
  PERSON_SQL,
  RECORDINGS_SQL,
  SESSIONS_SQL,
  TIMELINE_SQL,
  activitySql,
} from '@/lib/visitors/query';
import {
  count,
  numberOrNull,
  readVisitors,
  realIpsOf,
  text,
  visitorOf,
  type Step,
  type Visit,
  type Visitor,
} from '@/lib/visitors/read';
import { lookupOwner, type Owner } from '@/lib/visitors/whois';

export type PlaceSourceName = 'posthog' | 'proxycheck' | 'vercel';

/** Where one source puts one address; `osm` links the point on OpenStreetMap. */
export type PlaceReport = {
  source: PlaceSourceName;
  address: string | null;
  city: string | null;
  region: string | null;
  country: string | null;
  postal: string | null;
  lat: number | null;
  lon: number | null;
  /** How far off the source says it may be, in km. */
  radiusKm: number | null;
  osm: string | null;
};

/** Who owns an address; `real` for one WebRTC saw behind a VPN or relay. */
export type OwnerReport = { ip: string; real: boolean; owner: Owner };

/** One address the visitor used, with when it was first and last seen and how many events came from it. */
export type AddressSeen = { ip: string; first: string; last: string; events: number };

/** One TLS fingerprint (JA4) of the visitor's page loads. */
export type Ja4Seen = { value: string; first: string; last: string; count: number };

export type PropertyGroup =
  | 'device'
  | 'display'
  | 'network'
  | 'fingerprint'
  | 'prefs'
  | 'intl'
  | 'arrival'
  | 'other';

export type Property = { key: string; value: string };

export type VisitorDetail = {
  /** As the visitors page has always had it; `loyalty` counts the linked ids' days too. */
  visitor: Visitor;
  name: string;
  /** PostHog's clock, with the project's offset. */
  now: string;
  /** Newest first; each with the addresses WebRTC saw during it. */
  visits: Visit[];
  /** Other ids of the same person among the range's visitors. */
  sameAs: { id: string; name: string; why: LinkWhy }[];
  /** Every person property, by group, keys in order; values as text. */
  properties: Record<PropertyGroup, Property[]>;
  /** PostHog's place, proxycheck's for each address it named, then Vercel's. */
  places: PlaceReport[];
  /** The latest address's owner, then each real address's; unknown ones left out. */
  owners: OwnerReport[];
  addresses: AddressSeen[];
  ja4: Ja4Seen[];
};

const COPY_MAX = 80;
/** Server page views this far apart start another visit, for a reader without the script. */
const VISIT_GAP_MS = 30 * 60_000;
const OWNERS_AT_ONCE = 3;
/** Each owner is two requests (RDAP and reverse DNS): a forged address list stays cheap. */
const OWNERS_MAX = 4;
const VALUE_MAX = 500;

const DISPLAY: readonly string[] = [
  'device_pixel_ratio',
  'device_color_depth',
  'device_touch_points',
  'pointer',
];
const DEVICE: readonly string[] = [
  'storage_quota_mb',
  'private_hint',
  'adblock',
  'in_app',
  'pdf_viewer',
  'webdriver',
];
const NETWORK: readonly string[] = ['connection', 'save_data', 'webrtc_ips'];
const INTL: readonly string[] = ['languages', 'kbd_layout'];

/** The group a person property belongs to, by its name. */
function groupOf(key: string): PropertyGroup {
  if (key.startsWith('fp_')) return 'fingerprint';
  if (DISPLAY.includes(key)) return 'display';
  if (key.startsWith('device_') || key.startsWith('media_') || DEVICE.includes(key)) {
    return 'device';
  }
  if (
    NETWORK.includes(key) ||
    key.startsWith('connection_') ||
    key.startsWith('net_') ||
    key.startsWith('edge_')
  ) {
    return 'network';
  }
  if (key.startsWith('prefers_')) return 'prefs';
  if (key.startsWith('intl_') || INTL.includes(key)) return 'intl';
  if (key.startsWith('arrival_') || key.startsWith('$initial_')) return 'arrival';
  return 'other';
}

/** `PERSON_SQL`'s cell, JSON text or an object, as an object; anything else as none. */
function personOf(cell: unknown): Record<string, unknown> {
  let parsed: unknown = cell;
  if (typeof cell === 'string') {
    try {
      parsed = JSON.parse(cell);
    } catch {
      parsed = null;
    }
  }
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

/**
 * Person properties as grouped text: strings as they are, anything else as
 * JSON, each cut at 500 characters (they come from the visitor's browser and
 * reach the page as text only).
 */
function propertiesOf(
  person: Record<string, unknown>
): Record<PropertyGroup, Property[]> {
  const groups: Record<PropertyGroup, Property[]> = {
    device: [],
    display: [],
    network: [],
    fingerprint: [],
    prefs: [],
    intl: [],
    arrival: [],
    other: [],
  };
  for (const key of Object.keys(person).sort()) {
    const value: unknown = person[key];
    if (value === null || value === undefined) continue;
    const words = typeof value === 'string' ? value : JSON.stringify(value);
    groups[groupOf(key)].push({ key, value: words.slice(0, VALUE_MAX) });
  }
  return groups;
}

const osmOf = (lat: number | null, lon: number | null): string | null =>
  lat === null || lon === null
    ? null
    : `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=11/${lat}/${lon}`;

function report(
  source: PlaceSourceName,
  address: string | null,
  at: Omit<PlaceReport, 'source' | 'address' | 'osm'>
): PlaceReport | null {
  const known = Object.values(at).some((v) => v !== null);
  return known ? { source, address, ...at, osm: osmOf(at.lat, at.lon) } : null;
}

function proxycheckPlace(address: string | null, network: Network | null) {
  const at = network?.place;
  if (!at) return null;
  return report('proxycheck', address, {
    city: at.city,
    region: at.region,
    country: at.country ?? at.countryCode,
    postal: null,
    lat: at.lat,
    lon: at.lon,
    radiusKm: null,
  });
}

/**
 * Each source's place for the visitor's addresses, sources without any left
 * out. proxycheck's is the stored network's: the real address's when the
 * visit found one behind a VPN.
 */
function placesOf(v: Visitor): PlaceReport[] {
  return [
    report('posthog', v.ip, {
      city: v.city,
      region: v.region,
      country: v.country ?? v.countryCode,
      postal: v.postal,
      lat: v.lat,
      lon: v.lon,
      radiusKm: v.placeRadiusKm,
    }),
    proxycheckPlace(v.realIp ?? v.ip, v.network),
    report('vercel', v.ip, { ...v.edge, radiusKm: null }),
  ].filter((p): p is PlaceReport => p !== null);
}

/**
 * Owners of the latest address and the real ones, at most `OWNERS_MAX`, three
 * lookups at a time; owners nothing is known of are left out.
 */
async function ownersOf(v: Visitor): Promise<OwnerReport[]> {
  const wanted = [
    ...(v.ip ? [{ ip: v.ip, real: false }] : []),
    ...v.realIps.filter((ip) => ip !== v.ip).map((ip) => ({ ip, real: true })),
  ].slice(0, OWNERS_MAX);
  const found: OwnerReport[] = [];
  for (let i = 0; i < wanted.length; i += OWNERS_AT_ONCE) {
    const batch = wanted.slice(i, i + OWNERS_AT_ONCE);
    const owners = await Promise.all(batch.map(({ ip }) => lookupOwner(ip)));
    batch.forEach(({ ip, real }, j) => {
      if (Object.values(owners[j]).some((part) => part !== null)) {
        found.push({ ip, real, owner: owners[j] });
      }
    });
  }
  return found;
}

const cell = (v: unknown): string => (v === null || v === undefined ? '' : String(v));

/**
 * A reader without the script has only the server's page views, which carry no
 * session: views under `VISIT_GAP_MS` apart are one visit, oldest first.
 */
function serverVisitsOf(timeline: unknown[][]): Visit[] {
  const visits: Visit[] = [];
  let last = Number.NEGATIVE_INFINITY;
  for (const [ts, event, , path] of [...timeline].reverse()) {
    if (event !== 'server_pageview') continue;
    const at = Date.parse(String(ts));
    let visit = visits.at(-1);
    if (!visit || at - last >= VISIT_GAP_MS) {
      visit = {
        sessionId: `server-${String(ts)}`,
        start: String(ts),
        seconds: 0,
        source: '',
        recording: false,
        webrtcIps: [],
        steps: [],
      };
      visits.push(visit);
    }
    visit.seconds = Math.max(0, Math.round((at - Date.parse(visit.start)) / 1000));
    visit.steps.push({
      kind: 'page',
      path: text(path) ?? '/',
      seconds: null,
      depth: null,
    });
    last = at;
  }
  return visits.reverse();
}

/**
 * One visitor's visits, newest first. Per session, events oldest first: a page
 * view opens a page step; a later event naming that page as the one just left
 * fills its time and scroll; outbound clicks and copied text add their steps;
 * `visitor_network` adds the addresses WebRTC saw. A reader the script sent
 * no page view for (blocked, or a background tab never seen) gets its visits
 * from the server's page views instead.
 */
function visitsOf(
  timeline: unknown[][],
  sessions: unknown[][],
  recordings: unknown[][]
): Visit[] {
  if (!timeline.some((row) => row[1] === '$pageview')) return serverVisitsOf(timeline);
  const recorded = new Set(recordings.map((r) => String(r[0])));
  const sessionById = new Map(sessions.map((r) => [String(r[0]), r]));
  const visits = new Map<string, { visit: Visit; open: Step | null; last: string }>();
  for (const [
    ts,
    event,
    sid,
    path,
    prevPath,
    prevSeconds,
    prevDepth,
    url,
    copied,
    webrtc,
  ] of [...timeline].reverse()) {
    const id = text(sid);
    if (id === null) continue;
    let entry = visits.get(id);
    if (!entry) {
      const s = sessionById.get(id);
      entry = {
        visit: {
          sessionId: id,
          start: s ? String(s[1]) : String(ts),
          seconds: s ? count(s[2]) : 0,
          source: s ? sourceOf(text(s[3])) : '',
          recording: recorded.has(id),
          webrtcIps: [],
          steps: [],
        },
        open: null,
        last: String(ts),
      };
      visits.set(id, entry);
    }
    entry.last = String(ts);
    const { open, visit } = entry;
    if (open?.kind === 'page' && open.seconds === null && text(prevPath) === open.path) {
      open.seconds = numberOrNull(prevSeconds);
      open.depth = numberOrNull(prevDepth);
    }
    if (event === '$pageview') {
      const step: Step = {
        kind: 'page',
        path: text(path) ?? '/',
        seconds: null,
        depth: null,
      };
      visit.steps.push(step);
      entry.open = step;
    } else if (event === '$autocapture' && text(url)) {
      try {
        const host = new URL(String(url)).hostname;
        if (host) visit.steps.push({ kind: 'out', host });
      } catch {
        // Not a URL: nothing to show.
      }
    } else if (event === 'visitor_network') {
      for (const ip of realIpsOf(text(webrtc), null)) {
        if (!visit.webrtcIps.includes(ip)) visit.webrtcIps.push(ip);
      }
    } else if (event === '$copy_autocapture') {
      const words = (text(copied) ?? '').replace(/\s+/g, ' ').trim().slice(0, COPY_MAX);
      if (words) visit.steps.push({ kind: 'copy', text: words });
    }
  }
  for (const { visit, last } of visits.values()) {
    if (!sessionById.has(visit.sessionId)) {
      visit.seconds = Math.max(
        0,
        Math.round((Date.parse(last) - Date.parse(visit.start)) / 1000)
      );
    }
  }
  return [...visits.values()]
    .map((e) => e.visit)
    .sort((a, b) => Date.parse(b.start) - Date.parse(a.start));
}

/**
 * Everything known about the visitor `id`, all-time, with its links from the
 * read over `range`; null when PostHog has no activity for the id. A failed
 * query of the visitor's own rejects; a failed read logs one line and leaves
 * the links out; a failed owner lookup leaves its row out. No network is
 * looked up: the one stored at the visit is shown. The id reaches PostHog as
 * a query value only.
 */
export async function visitorDetail(
  env: PostHogQueryEnv,
  id: string,
  range: AnalyticsRange
): Promise<VisitorDetail | null> {
  const values = { id };
  const [person, activity, sessions, timeline, recordings, addresses, ja4, read] =
    await Promise.all([
      runHogQL(env, PERSON_SQL, values),
      runHogQL(env, activitySql(range, 'one'), values),
      runHogQL(env, SESSIONS_SQL, values),
      runHogQL(env, TIMELINE_SQL, values),
      runHogQL(env, RECORDINGS_SQL, values),
      runHogQL(env, ADDRESSES_SQL, values),
      runHogQL(env, JA4_SQL, values),
      readVisitors(env, range).then(
        (value) => ({ ok: true as const, value }),
        (err: unknown) => {
          console.error(
            `analytics: visitor links failed (${err instanceof Error ? err.name : 'error'})`
          );
          return { ok: false as const };
        }
      ),
    ]);
  const row = activity[0];
  if (!row) return null;
  const props = personOf(person[0]?.[0]);
  // Sessions come newest first: the last is how they first arrived.
  const earliest = sessions.at(-1);
  const arrival = earliest && [
    id,
    earliest[3],
    earliest[4],
    sessions.reduce((sum, s) => sum + count(s[2]), 0),
  ];
  const own = visitorOf(props, row, arrival);
  const linked = read.ok ? read.value.visitors.find((v) => v.id === id) : undefined;
  const visitor: Visitor = linked
    ? { ...own, sameAs: linked.sameAs, loyalty: linked.loyalty }
    : own;
  return {
    visitor,
    name: visitorName(id),
    now: text(row[23]) ?? new Date().toISOString(),
    visits: visitsOf(timeline, sessions, recordings),
    sameAs: visitor.sameAs.map((s) => ({
      id: s.id,
      name: visitorName(s.id),
      why: s.why,
    })),
    properties: propertiesOf(props),
    places: placesOf(visitor),
    owners: await ownersOf(visitor),
    addresses: addresses.flatMap(([ip, first, last, events]) =>
      cell(ip)
        ? [
            {
              ip: cell(ip),
              first: cell(first),
              last: cell(last),
              events: count(events),
            },
          ]
        : []
    ),
    ja4: ja4.flatMap(([value, first, last, n]) =>
      cell(value)
        ? [
            {
              value: cell(value),
              first: cell(first),
              last: cell(last),
              count: count(n),
            },
          ]
        : []
    ),
  };
}
