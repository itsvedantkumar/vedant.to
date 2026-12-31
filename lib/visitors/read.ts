// Who came: every visitor with activity in a range or the period before it, as
// PostHog holds them. What each visitor is (`visitor_kind`) and the network
// they are on were decided once at the visit (lib/visitors/stamp.ts) and are
// only read here: three queries joined by id, the groups the cards show worked
// out from the activity, and ids that are probably one person linked
// (lib/visitors/links.ts). Nothing worked out here is read back to decide who
// counts.
import { cachedHogQL, cut, windowOf, type PostHogQueryEnv } from '@/lib/posthog/query';
import type { AnalyticsRange } from '@/lib/validation';
import type { VisitorKind } from '@/lib/visitors/kind.mjs';
import {
  depthOf,
  deviceWords,
  loyaltyOf,
  osVersionOf,
  readsOf,
  sourceOf,
  sourceSiteOf,
  uaParts,
} from '@/lib/visitors/labels';
import { linkVisitors, type LinkNode, type SameAs } from '@/lib/visitors/links';
import { isPublicAddress, type Network, type NetworkKind } from '@/lib/visitors/network';
import {
  PEOPLE_KEYS,
  VISITORS_MAX,
  activitySql,
  arrivalsSql,
  peopleSql,
  type PeopleKey,
} from '@/lib/visitors/query';

export type Loyalty = 'first-time' | 'came-back' | 'regular';
export type Depth = 'end' | 'part' | 'glance';

/** One page's reading, all-time: seconds summed, furthest scroll 0 to 1. */
export type Reading = { path: string; seconds: number; depth: number | null };

/** Device facts the visitor's browser sent; null when it did not. */
export type Facts = {
  model: string | null;
  platformVersion: string | null;
  arch: string | null;
  gpu: string | null;
  memoryGb: string | null;
  cores: string | null;
  languages: string | null;
  connection: string | null;
  /** `navigator.maxTouchPoints`: above 1 on an iPad that says it is a Mac. */
  touchPoints: string | null;
  pixelRatio: string | null;
  /** The browser fingerprint (`fp_id`) and the library's confidence in it, 0 to 1. */
  fpId: string | null;
  fpConfidence: string | null;
  /** The public addresses WebRTC saw on the latest load, comma-separated. */
  webrtcIps: string | null;
};

/** Where Vercel's edge put the latest server page view; null parts it did not say. */
export type Edge = {
  city: string | null;
  region: string | null;
  country: string | null;
  postal: string | null;
  lat: number | null;
  lon: number | null;
};

export type { SameAs } from '@/lib/visitors/links';

/**
 * One visitor's part of the cards over the range and the period before it
 * (lib/visitors/cards.ts). Bucket keys are `is_cur × 100000 + bucket`, the
 * buckets `mapOverview` (lib/posthog/query.ts) counts: `is_cur` 1 in the range,
 * 0 in the period before.
 */
export type VisitorWindow = {
  /** Script page views per bucket key. */
  views: Map<number, number>;
  /** Pages the script saw viewed in the range. */
  pages: string[];
  /** Per page left in the range: the furthest scroll (0 to 1) summed, and how many were measured. */
  scroll: Map<string, { sum: number; n: number }>;
  /** Visits per bucket key, and their seconds summed. */
  visits: Map<number, number>;
  seconds: Map<number, number>;
  /** The range's visits per `channel + '\n' + site` (`$direct` for none); never the site itself. */
  sources: Map<string, number>;
};

/** The four groups as PostHog holds them (`visitor_loyalty` …); null when never saved. */
export type StoredGroups = {
  loyalty: string | null;
  reads: string | null;
  depth: string | null;
  source: string | null;
};

/** One visitor: their stored labels and facts, and what their activity adds up to. */
export type Visitor = {
  id: string;
  /** Decided at the visit; null when PostHog holds no label for the id yet. */
  kind: VisitorKind | null;
  /** On an address V's signed-in browser used in the last 7 days, on a home or office line. */
  yourWifi: boolean;
  /** Timestamps are PostHog's own, with the project's offset. */
  firstSeen: string;
  lastSeen: string;
  /** Seen in the range itself, not only in the period before it. */
  current: boolean;
  sessions: number;
  days: number;
  /** Page views, all-time: the script's, or the server's when the script reported none. */
  views: number;
  /** `$autocapture` events, all-time. */
  clicks: number;
  /**
   * `blocked`: the server saw page views, the script sent nothing at all, and
   * no report ever came from the browser (a blocker or no JavaScript).
   */
  script: 'ran' | 'blocked';
  /** The latest server page view's user agent. */
  userAgent: string | null;
  /** The address the server saw on the latest stamped visit. */
  ip: string | null;
  /** PostHog's GeoIP guess; `placeOf` (lib/visitors/labels.ts) decides what is shown. */
  city: string | null;
  region: string | null;
  regionCode: string | null;
  countryCode: string | null;
  country: string | null;
  /** How far off GeoIP says its guess may be, in km; null when it did not say. */
  placeRadiusKm: number | null;
  /** GeoIP's postal code and point. */
  postal: string | null;
  lat: number | null;
  lon: number | null;
  edge: Edge;
  /** Page views the server counted, all-time, whether or not the script ran. */
  serverViews: number;
  /** The script's events (page views, leaves, clicks), all-time. */
  browserEvents: number;
  /** Up to 400 calendar days seen (`YYYY-MM-DD`). */
  dayList: string[];
  deviceType: string | null;
  os: string | null;
  osVersion: string | null;
  browser: string | null;
  browserVersion: number | null;
  language: string | null;
  /** The browser's own clock zone (`intl_zone`). */
  zone: string | null;
  screenWidth: number | null;
  screenHeight: number | null;
  /** Up to 40 paths viewed: by the script, or by the server when the script reported none. */
  paths: string[];
  /**
   * The network the visitor is really on: the address's, or behind a VPN or
   * data centre that of the real address WebRTC saw (`realIp`).
   */
  network: Network | null;
  /** WebRTC's public addresses that are not `ip`, at most four. */
  realIps: string[];
  /** The real address the network was taken from; null when none was. */
  realIp: string | null;
  /** The VPN or data centre network `ip` is on, when `realIp` was used. */
  via: Network | null;
  /** Other ids of the same person among the read's visitors. */
  sameAs: SameAs[];
  reading: Reading[];
  /** How they first arrived, in `CHANNELS` words, else `other`. */
  source: string;
  /** The site they first came from, or `direct`. */
  sourceSite: string;
  /** All their visits' length summed. */
  seconds: number;
  /** By distinct days across every id of the same person. */
  loyalty: Loyalty;
  reads: string;
  depth: Depth;
  facts: Facts;
  groups: StoredGroups;
  window: VisitorWindow;
};

/** `depth` is the furthest scroll, 0 to 1; `seconds` null when the page's time never arrived. */
export type Step =
  | { kind: 'page'; path: string; seconds: number | null; depth: number | null }
  | { kind: 'out'; host: string }
  | { kind: 'copy'; text: string };

export type Visit = {
  sessionId: string;
  start: string;
  seconds: number;
  /** In `CHANNELS` words; `''` when PostHog has no session row for it. */
  source: string;
  recording: boolean;
  /** Public addresses WebRTC saw during the visit. */
  webrtcIps: string[];
  steps: Step[];
};

/**
 * When the server began counting readers: its earliest page view among the
 * visitors (`at`, PostHog's own timestamp), and whether the range starts
 * before it (`clips`), so the server's and the script's counts compare only
 * from `at` on.
 */
export type ServerSince = { at: string; clips: boolean };

export type Visitors = {
  /** PostHog's clock, with the project's offset. */
  now: string;
  /** PostHog's date (`YYYY-MM-DD`) and hour in the project's zone: the chart's anchor. */
  today: string;
  hourNow: number;
  /** Newest first. */
  visitors: Visitor[];
  /** Null when the server saw none of the visitors. */
  serverSince: ServerSince | null;
};

/** Real addresses kept per visitor; a real browser's WebRTC finds one or two. */
const REAL_IPS_MAX = 4;
const NETWORK_KINDS: readonly string[] = [
  'mobile',
  'line',
  'vpn',
  'data-centre',
  'unknown',
];
const KINDS: readonly string[] = ['you', 'automated', 'reader', 'quick look'];
// The three queries run together and each scans every event or person; a
// cold scan of the live project takes 2 to 6 s.
const READ_TIMEOUT_MS = 20_000;

// --- cells to values ---------------------------------------------------------
// Every text is cut (`cut`): most of these a visitor's own browser wrote.

export const text = (v: unknown): string | null =>
  v === null || v === undefined || v === '' ? null : cut(v);

/** As stored: `''` stays `''`, so a group saved empty is not saved again each load. */
const raw = (v: unknown): string | null =>
  v === null || v === undefined ? null : cut(v);

export const count = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

export const numberOrNull = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const strings = (v: unknown): string[] =>
  Array.isArray(v)
    ? v.flatMap((x) => (typeof x === 'string' && x !== '' ? [cut(x)] : []))
    : [];

/** A boolean person property: PostHog answers it as `true` or as the text `'true'`. */
const flag = (v: unknown): boolean => v === true || v === 'true';

/**
 * A `sumMapIf` or `maxMapIf` cell as PostHog answers it, a pair of arrays
 * `[keys, values]` (pinned in tests/visitor-read.test.ts); keys `key` refuses
 * and values that are not numbers are dropped.
 */
function pairs<K>(cell: unknown, key: (k: unknown) => K | null): Map<K, number> {
  const out = new Map<K, number>();
  if (!Array.isArray(cell) || !Array.isArray(cell[0]) || !Array.isArray(cell[1])) {
    return out;
  }
  const [keys, values] = cell as [unknown[], unknown[]];
  keys.forEach((k, i) => {
    const at = key(k);
    const n = numberOrNull(values[i]);
    if (at !== null && n !== null) out.set(at, (out.get(at) ?? 0) + n);
  });
  return out;
}

const bucketKey = (k: unknown): number | null => {
  const n = numberOrNull(k);
  return n !== null && Number.isInteger(n) ? n : null;
};

/**
 * The first `REAL_IPS_MAX` public addresses in a `webrtc_ips` value other than
 * `ip`. The browser writes the value through the public token, so a forged
 * list of hundreds must not become hundreds of lookups or links.
 */
export function realIpsOf(webrtcIps: string | null, ip: string | null): string[] {
  const found = new Set<string>();
  for (const part of (webrtcIps ?? '').split(',')) {
    const a = part.trim();
    if (a !== ip && isPublicAddress(a)) found.add(a);
    if (found.size === REAL_IPS_MAX) break;
  }
  return [...found];
}

/**
 * Where a range starts, in ms, from PostHog's `now` (see `WINDOWS` in
 * lib/posthog/query.ts): today from midnight in the project's zone (the
 * offset `now` carries), the others that many days back.
 */
function rangeStartMs(range: AnalyticsRange, now: string): number {
  if (range !== 'today') return Date.parse(now) - windowOf(range).days * 86_400_000;
  const offset = now.match(/(?:Z|[+-]\d{2}:\d{2})$/)?.[0] ?? 'Z';
  return Date.parse(`${now.slice(0, 10)}T00:00:00${offset}`);
}

/** The earliest server page view among `activitySql` rows that have one. */
export function serverSinceOf(
  rows: readonly (readonly unknown[])[],
  range: AnalyticsRange,
  now: string
): ServerSince | null {
  let at: string | null = null;
  for (const row of rows) {
    const first = text(row[14]);
    if (count(row[8]) === 0 || first === null) continue;
    if (at === null || Date.parse(first) < Date.parse(at)) at = first;
  }
  return at === null ? null : { at, clips: rangeStartMs(range, now) < Date.parse(at) };
}

type Props = Readonly<Record<string, unknown>>;

function networkOf(
  name: string | null,
  kind: string | null,
  rest: Omit<Network, 'name' | 'kind'>
): Network | null {
  if (name === null || kind === null || !NETWORK_KINDS.includes(kind)) return null;
  return { name, kind: kind as NetworkKind, ...rest };
}

function factsOf(p: (key: PeopleKey) => string | null): Facts {
  return {
    model: p('device_model'),
    platformVersion: p('device_platform_version'),
    arch: p('device_arch'),
    gpu: p('device_gpu'),
    memoryGb: p('device_memory_gb'),
    cores: p('device_cores'),
    languages: p('languages'),
    connection: p('connection'),
    touchPoints: p('device_touch_points'),
    pixelRatio: p('device_pixel_ratio'),
    fpId: p('fp_id'),
    fpConfidence: p('fp_confidence'),
    webrtcIps: p('webrtc_ips'),
  };
}

/** Seconds and furthest content scroll per page left; a negative depth was never measured. */
function readingOf(seconds: unknown, depths: unknown): Reading[] {
  const depthByPath = pairs(depths, text);
  return [...pairs(seconds, text)].map(([p, s]) => {
    const d = depthByPath.get(p);
    return { path: p, seconds: s, depth: d === undefined || d < 0 ? null : d };
  });
}

/** The first language the browser prefers, else the first its requests accepted. */
function languageOf(languages: string | null, accepted: string | null): string | null {
  const first = (list: string | null, split: RegExp) =>
    list?.split(split)[0]?.trim() || null;
  return first(languages, /,/) ?? first(accepted, /[,;]/);
}

/**
 * One visitor from their person properties (`props`, keyed by property name:
 * a `peopleSql` row's or `PERSON_SQL`'s JSON), their `activitySql` row and
 * their `arrivalsSql` row (`[id, channel, domain, seconds]` is enough when the
 * window's visits are not wanted). No person reads as nothing stored: `kind`
 * null. A reader the script never reported a page view for has the server's
 * views, paths and visits (at least one a day); PostHog's own device words
 * fall back to the server's user agent.
 */
export function visitorOf(
  props: Props,
  row: readonly unknown[],
  arrival: readonly unknown[] | undefined
): Visitor {
  const p = (key: PeopleKey) => text(props[key]);
  const pageviews = count(row[6]);
  const serverViews = count(row[8]);
  const browserEvents = count(row[9]);
  const fromServer = serverViews > 0 && pageviews === 0;
  const userAgent = p('$raw_user_agent');
  const ua = userAgent ? uaParts(userAgent) : null;
  const days = count(row[4]);
  const facts = factsOf(p);
  const ip = p('net_ip');
  const realIp = p('real_ip');
  const reading = readingOf(row[15], row[16]);
  const paths = strings(fromServer ? row[11] : row[10]);
  const os = p('$os') ?? ua?.os ?? null;
  const kind = p('visitor_kind');
  const sums = pairs(row[19], text);
  const scroll = new Map(
    [...pairs(row[20], text)].map(([path, n]) => [path, { sum: sums.get(path) ?? 0, n }])
  );
  const version = numberOrNull(props.$browser_version);
  return {
    id: String(row[0]),
    kind: kind !== null && KINDS.includes(kind) ? (kind as VisitorKind) : null,
    yourWifi: flag(props.your_wifi),
    firstSeen: String(row[1]),
    lastSeen: String(row[2]),
    current: row[3] === true || Number(row[3]) === 1,
    // The server knows no sessions: at least one visit a day.
    sessions: fromServer ? Math.max(count(row[5]), days) : count(row[5]),
    days,
    views: fromServer ? serverViews : pageviews,
    clicks: count(row[7]),
    script:
      serverViews > 0 && browserEvents === 0 && !flag(props.scripted) ? 'blocked' : 'ran',
    userAgent,
    ip,
    city: p('$geoip_city_name'),
    region: p('$geoip_subdivision_1_name'),
    regionCode: p('$geoip_subdivision_1_code'),
    countryCode: p('$geoip_country_code'),
    country: p('$geoip_country_name'),
    placeRadiusKm: numberOrNull(props.$geoip_accuracy_radius),
    postal: p('$geoip_postal_code'),
    lat: numberOrNull(props.$geoip_latitude),
    lon: numberOrNull(props.$geoip_longitude),
    edge: {
      city: p('edge_city'),
      region: p('edge_region'),
      country: p('edge_country'),
      postal: p('edge_postal'),
      lat: numberOrNull(props.edge_lat),
      lon: numberOrNull(props.edge_lon),
    },
    serverViews,
    browserEvents,
    dayList: strings(row[12]),
    deviceType: p('$device_type') ?? ua?.deviceType ?? null,
    os,
    osVersion: osVersionOf({ os, osVersion: p('$os_version'), facts }),
    browser: p('$browser') ?? ua?.browser ?? null,
    browserVersion: version === null ? null : Math.trunc(version),
    language: languageOf(facts.languages, p('accept_language')),
    zone: p('intl_zone'),
    screenWidth: numberOrNull(props.$screen_width),
    screenHeight: numberOrNull(props.$screen_height),
    paths,
    network: networkOf(p('net_name'), p('net_kind'), {
      asn: p('net_asn'),
      org: p('net_org'),
      ...((p('net_city') ??
      p('net_region') ??
      p('net_rc') ??
      p('net_country') ??
      p('net_cc'))
        ? {
            place: {
              city: p('net_city'),
              region: p('net_region'),
              regionCode: p('net_rc'),
              country: p('net_country'),
              countryCode: p('net_cc'),
              lat: numberOrNull(props.net_lat),
              lon: numberOrNull(props.net_lon),
            },
          }
        : {}),
    }),
    realIps: realIpsOf(facts.webrtcIps, ip),
    realIp,
    via: realIp
      ? networkOf(p('via_name'), p('via_kind'), { asn: null, org: null })
      : null,
    sameAs: [],
    reading,
    source: sourceOf(text(arrival?.[1])),
    sourceSite: sourceSiteOf(text(arrival?.[2])),
    seconds: count(arrival?.[3]),
    loyalty: loyaltyOf(days),
    reads: readsOf(reading, paths),
    depth: depthOf(reading),
    facts,
    groups: {
      loyalty: raw(props.visitor_loyalty),
      reads: raw(props.visitor_reads),
      depth: raw(props.visitor_depth),
      source: raw(props.visitor_source),
    },
    window: {
      views: pairs(row[17], bucketKey),
      pages: strings(row[18]),
      scroll,
      visits: pairs(arrival?.[4], bucketKey),
      seconds: pairs(arrival?.[5], bucketKey),
      sources: pairs(arrival?.[6], text),
    },
  };
}

/**
 * Links the visitors into people (lib/visitors/links.ts) by fingerprint and
 * every address each was seen on (`activity`, in the same order): each gets
 * its other ids, and its loyalty by the days of the whole set.
 */
function linkPeople(visitors: Visitor[], activity: readonly unknown[][]): Visitor[] {
  const nodes: LinkNode[] = visitors.map((v, i) => {
    const device = deviceWords(v);
    const addresses = [v.ip, ...strings(activity[i][13]), ...v.realIps, v.realIp];
    return {
      id: v.id,
      fpId: v.facts.fpId,
      apple: device.startsWith('iphone') || device.startsWith('ipad'),
      owner: v.kind === 'you',
      addresses: addresses.filter((a): a is string => a !== null),
      line: v.network?.kind === 'line' ? v.network.name : null,
      days: v.dayList,
    };
  });
  const links = linkVisitors(nodes);
  return visitors.map((v) => {
    const link = links.get(v.id)!;
    if (link.sameAs.length === 0) return v;
    return { ...v, sameAs: link.sameAs, loyalty: loyaltyOf(Math.max(v.days, link.days)) };
  });
}

/**
 * Everyone with activity in the range or the period before it, newest first,
 * linked into people. The activity, people and arrivals queries run together
 * through the one-minute cache; any failure rejects. An id with no activity
 * row is left out; one PostHog holds no person for reads as unlabelled.
 */
export async function readVisitors(
  env: PostHogQueryEnv,
  range: AnalyticsRange
): Promise<Visitors> {
  const ask = (sql: string) => cachedHogQL(env, sql, {}, READ_TIMEOUT_MS);
  const [activity, people, arrivals] = await Promise.all([
    ask(activitySql(range)),
    ask(peopleSql(range)),
    ask(arrivalsSql(range)),
  ]);
  if (activity.length >= VISITORS_MAX) {
    console.error(`analytics: only the newest ${VISITORS_MAX} visitors were read`);
  }
  const propsById = new Map(
    people.map((row) => [
      String(row[0]),
      Object.fromEntries(PEOPLE_KEYS.map((key, i) => [key, row[i + 1]])),
    ])
  );
  const arrivalById = new Map(
    arrivals.flatMap((row) => (text(row[0]) === null ? [] : [[String(row[0]), row]]))
  );
  const visitors = linkPeople(
    activity.map((row) =>
      visitorOf(propsById.get(String(row[0])) ?? {}, row, arrivalById.get(String(row[0])))
    ),
    activity
  );
  const first = activity[0];
  const now = text(first?.[23]) ?? new Date().toISOString();
  return {
    now,
    today: text(first?.[21]) ?? now.slice(0, 10),
    hourNow: first ? count(first[22]) : new Date().getUTCHours(),
    visitors,
    serverSince: serverSinceOf(activity, range, now),
  };
}
