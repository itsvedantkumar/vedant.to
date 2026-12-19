// Everything known about one visitor, for its page: who they are and which
// other ids are the same person, every person property grouped by what it
// describes, where each source puts their address (PostHog's GeoIP,
// proxycheck, Vercel's edge) with a map link, who owns each address, every
// address they used, their TLS fingerprints, and each visit. The census over
// the range runs beside it for the links; its failure costs only those.
import { runHogQL, type PostHogQueryEnv } from '@/lib/posthog/query';
import type { AnalyticsRange } from '@/lib/validation';
import {
  fetchVisitor,
  takeCensus,
  type Visit,
  type Visitor,
} from '@/lib/visitors/census';
import { visitorName } from '@/lib/visitors/labels';
import type { LinkWhy } from '@/lib/visitors/links';
import type { Network } from '@/lib/visitors/network';
import { ADDRESSES_SQL, JA4_SQL, PERSON_SQL } from '@/lib/visitors/query';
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
  /** Other ids of the same person in the range's census. */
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

/**
 * PostHog's person properties JSON as grouped text: strings as they are,
 * anything else as JSON, each cut at 500 characters (they come from the
 * visitor's browser and reach the page as text only).
 */
function propertiesOf(cell: unknown): Record<PropertyGroup, Property[]> {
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
  let parsed: unknown = cell;
  if (typeof cell === 'string') {
    try {
      parsed = JSON.parse(cell);
    } catch {
      parsed = null;
    }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return groups;
  }
  for (const key of Object.keys(parsed).sort()) {
    const value: unknown = (parsed as Record<string, unknown>)[key];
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
    lat: null,
    lon: null,
    radiusKm: null,
  });
}

/** Each source's place for the visitor's addresses, sources without any left out. */
function placesOf(v: Visitor): PlaceReport[] {
  const seenNetwork = v.via ?? v.network;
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
    proxycheckPlace(v.ip, seenNetwork),
    v.realIp ? proxycheckPlace(v.realIp, v.network) : null,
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
const countOf = (v: unknown): number => (Number.isFinite(Number(v)) ? Number(v) : 0);

/**
 * Everything known about the visitor `id`, all-time, with its links from the
 * census over `range`; null when PostHog has no events for the id. A failed
 * query of the visitor's own rejects; a failed census logs one line and
 * leaves the links out; a failed owner lookup leaves its row out. The id
 * reaches PostHog as a query value only. `pages` are the site's own
 * (lib/dashboard/page-titles.ts `sitePages`), null when unread.
 */
export async function visitorDetail(
  env: PostHogQueryEnv,
  id: string,
  range: AnalyticsRange,
  pages: ReadonlySet<string> | null
): Promise<VisitorDetail | null> {
  const values = { id };
  const [found, person, addresses, ja4, census] = await Promise.all([
    fetchVisitor(env, id, pages),
    runHogQL(env, PERSON_SQL, values),
    runHogQL(env, ADDRESSES_SQL, values),
    runHogQL(env, JA4_SQL, values),
    takeCensus(env, range, pages).then(
      (value) => ({ ok: true as const, value }),
      (err: unknown) => {
        console.error(
          `analytics: visitor links failed (${err instanceof Error ? err.name : 'error'})`
        );
        return { ok: false as const };
      }
    ),
  ]);
  if (!found) return null;
  const linked = census.ok ? census.value.visitors.find((v) => v.id === id) : undefined;
  const visitor: Visitor = linked
    ? { ...found.visitor, sameAs: linked.sameAs, loyalty: linked.loyalty }
    : found.visitor;
  return {
    visitor,
    name: visitorName(id),
    now: found.now,
    visits: found.visits,
    sameAs: visitor.sameAs.map((s) => ({
      id: s.id,
      name: visitorName(s.id),
      why: s.why,
    })),
    properties: propertiesOf(person[0]?.[0]),
    places: placesOf(visitor),
    owners: await ownersOf(visitor),
    addresses: addresses.flatMap(([ip, first, last, events]) =>
      cell(ip)
        ? [
            {
              ip: cell(ip),
              first: cell(first),
              last: cell(last),
              events: countOf(events),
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
              count: countOf(n),
            },
          ]
        : []
    ),
  };
}
