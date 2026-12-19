// Who came: every visitor seen in a range and the period before it, with the
// owner's own visitors and the automated ones told apart, and each sorted into
// the groups the analytics cards show. Worked out on every admin page load from
// PostHog's events (the source of truth) and written back to PostHog as person
// properties, so its own screens and the cards' SQL can leave the same people
// out. Labels the stored copy does not know yet travel as `pending` ids.
// An id a restore replaced is the same browser, so it is folded into the id
// that survives before anything is counted or judged; ids that are probably one
// person (a shared fingerprint with a shared address or line:
// lib/visitors/links.ts) are linked, and behind a VPN the address WebRTC saw
// names where they are.
import { createHash } from 'node:crypto';
import {
  runHogQL,
  windowOf,
  type Audience,
  type PostHogQueryEnv,
} from '@/lib/posthog/query';
import { setPersonProperties, type PersonUpdate } from '@/lib/posthog/capture';
import { redis } from '@/lib/redis';
import type { AnalyticsRange } from '@/lib/validation';
import {
  judge,
  newestChromeByMonth,
  type ChromeMonth,
  type Head,
  type Verdict,
} from '@/lib/visitors/judge';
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
import {
  foldRestores,
  linkVisitors,
  type LinkNode,
  type SameAs,
} from '@/lib/visitors/links';
import {
  isPublicAddress,
  lookupNetworks,
  type Network,
  type NetworkKind,
} from '@/lib/visitors/network';
import { ownerAddresses } from '@/lib/visitors/owner';
import {
  CHROME_SQL,
  RECORDINGS_SQL,
  SESSIONS_SQL,
  TIMELINE_SQL,
  arrivalsSql,
  linksSql,
  profilesSql,
  readingSql,
  seenSql,
} from '@/lib/visitors/query';

export type Loyalty = 'first-time' | 'came-back' | 'regular';
export type Depth = 'end' | 'part' | 'glance';
export type Mine = 'you' | 'probably you' | null;

/** One page's reading, all-time: seconds summed, furthest scroll 0 to 1. */
export type Reading = { path: string; seconds: number; depth: number | null };

/** The person's stored properties as PostHog holds them; null when never set. */
export type Stored = {
  /** `$internal_or_test_user` is true: a browser the owner marked at sign-in. */
  owner: boolean;
  kind: string | null;
  why: string | null;
  mine: string | null;
  loyalty: string | null;
  reads: string | null;
  depth: string | null;
  source: string | null;
  netName: string | null;
  netKind: string | null;
  netAsn: string | null;
  netOrg: string | null;
  script: string | null;
};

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

/** One row of the `seen` query, its stored properties, and what the census made of them. */
export type Visitor = Head & {
  id: string;
  /** Seen in the range itself, not only in the period before it. */
  current: boolean;
  sessions: number;
  days: number;
  ip: string | null;
  /** PostHog's GeoIP guess; `placeOf` (lib/visitors/labels.ts) decides what is shown. */
  city: string | null;
  region: string | null;
  countryCode: string | null;
  country: string | null;
  /** How far off GeoIP says its guess may be, in km; null when it did not say. */
  placeRadiusKm: number | null;
  /** GeoIP's postal code and point for the latest address. */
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
  device: string | null;
  os: string | null;
  osVersion: string | null;
  language: string | null;
  screenWidth: number | null;
  screenHeight: number | null;
  webviewApp: string | null;
  botName: string | null;
  /** Up to 40 paths viewed: by the script, or by the server when it was blocked. */
  paths: string[];
  /** Up to five addresses used on a day the owner's browsers used them. */
  shared: string[];
  stored: Stored;
  /**
   * The network the census goes by: the latest address's, or behind a VPN or
   * data centre the network of the real address WebRTC saw (`realIp`).
   */
  network: Network | null;
  /** WebRTC's public addresses that are not the latest address. */
  realIps: string[];
  /** The real address used for the network and place; null when none was. */
  realIp: string | null;
  /** The VPN or data centre network the latest address is on, when `realIp` was used. */
  via: Network | null;
  /** Other ids of the same person among the census's visitors. */
  sameAs: SameAs[];
  verdict: Verdict;
  mine: Mine;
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
 * census's visitors (`at`, PostHog's own timestamp), and whether the range
 * starts before it (`clips`), so the server's and the script's counts compare
 * only from `at` on.
 */
export type ServerSince = { at: string; clips: boolean };

export type Census = {
  /** PostHog's clock, with the project's offset. */
  now: string;
  /** Newest first. */
  visitors: Visitor[];
  /** Null when the server saw none of the visitors. */
  serverSince: ServerSince | null;
  /**
   * Ids the cards must leave out though PostHog's stored labels do not say so:
   * labelled on this load and not stored yet, or folded into another visitor
   * (labels are written to the surviving id only).
   */
  pending: { automated: string[]; mine: string[] };
};

const SAVE_MAX = 500;
// PostHog applies a $set to its persons table minutes later, so the stored
// labels read back stay stale in between; what was last sent per visitor is
// kept here so loads in that gap do not send (and bill) the same $set again.
const SENT_SECONDS = 7 * 86_400;
const SENT_WRITES_AT_ONCE = 50;
const COPY_MAX = 80;
/** Real addresses kept per visitor; a real browser's WebRTC finds one or two. */
const REAL_IPS_MAX = 4;
/** Server page views this far apart start another visit, for a reader without the script. */
const VISIT_GAP_MS = 30 * 60_000;
/** Networks that hide the person's own address. */
const HIDING: readonly string[] = ['vpn', 'data-centre'];
const NETWORK_KINDS: readonly string[] = [
  'mobile',
  'line',
  'vpn',
  'data-centre',
  'unknown',
];

// --- cells to values ---------------------------------------------------------

const text = (v: unknown): string | null =>
  v === null || v === undefined || v === '' ? null : String(v);

/** As stored: `''` stays `''`, so a label written empty is not rewritten each load. */
const raw = (v: unknown): string | null =>
  v === null || v === undefined ? null : String(v);

const count = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

const numberOrNull = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x !== '') : [];

type Base = Omit<
  Visitor,
  | 'stored'
  | 'sitePage'
  | 'network'
  | 'realIps'
  | 'realIp'
  | 'via'
  | 'sameAs'
  | 'verdict'
  | 'mine'
  | 'reading'
  | 'source'
  | 'sourceSite'
  | 'seconds'
  | 'loyalty'
  | 'reads'
  | 'depth'
  | 'facts'
>;

/** The `now()` column, last in every `seen` row. */
const nowOf = (row: unknown[] | undefined): string =>
  text(row?.at(-1)) ?? new Date().toISOString();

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

/** The earliest `firstServerView` of the `seen` rows with a server page view. */
function serverSinceOf(
  seen: unknown[][],
  range: AnalyticsRange,
  now: string
): ServerSince | null {
  let at: string | null = null;
  for (const row of seen) {
    const first = text(row[46]);
    if (count(row[30]) === 0 || first === null) continue;
    if (at === null || Date.parse(first) < Date.parse(at)) at = first;
  }
  return at === null ? null : { at, clips: rangeStartMs(range, now) < Date.parse(at) };
}

/**
 * A `seen` row (see `seenSql` for the column order). A reader with server page
 * views and no event at all from the script is `blocked`. Any script event
 * counts, not only `$pageview`: posthog-js holds that until a background tab is
 * seen, while its facts go out at once. Whenever the script reported no page
 * view (blocked, or a background tab never seen), the views and paths are the
 * server's, and the device comes from the user agent.
 */
function baseOf(row: unknown[]): Base {
  const serverViews = count(row[30]);
  const browserEvents = count(row[31]);
  const blocked = serverViews > 0 && browserEvents === 0 && count(row[45]) === 0;
  const fromServer = serverViews > 0 && count(row[6]) === 0;
  const userAgent = text(row[40]);
  const ua = fromServer && userAgent ? uaParts(userAgent) : null;
  const navigated = text(row[41]);
  return {
    id: String(row[0]),
    firstSeen: String(row[1]),
    lastSeen: String(row[2]),
    current: row[3] === true || Number(row[3]) === 1,
    // The server knows no sessions: at least one visit a day.
    sessions: fromServer ? Math.max(count(row[4]), count(row[5])) : count(row[4]),
    days: count(row[5]),
    views: fromServer ? serverViews : count(row[6]),
    clicks: count(row[7]),
    ip: text(row[8]),
    city: text(row[9]),
    region: text(row[10]),
    countryCode: text(row[11]),
    country: text(row[12]),
    geoZone: text(row[13]),
    zone: text(row[14]),
    deviceType: text(row[15]) ?? ua?.deviceType ?? null,
    device: text(row[16]),
    os: text(row[17]) ?? ua?.os ?? null,
    osVersion: text(row[18]),
    browser: text(row[19]) ?? ua?.browser ?? null,
    browserVersion: numberOrNull(row[20]),
    language: text(row[21]),
    screenWidth: numberOrNull(row[22]),
    screenHeight: numberOrNull(row[23]),
    webviewApp: text(row[24]),
    traffic: text(row[25]),
    botName: text(row[26]),
    paths: strings(fromServer ? row[39] : row[27]),
    shared: strings(row[28]),
    placeRadiusKm: numberOrNull(row[29]),
    serverViews,
    browserEvents,
    edge: {
      city: text(row[32]),
      region: text(row[33]),
      country: text(row[44]),
      postal: text(row[34]),
      lat: numberOrNull(row[35]),
      lon: numberOrNull(row[36]),
    },
    lat: numberOrNull(row[37]),
    lon: numberOrNull(row[38]),
    postal: text(row[43]),
    userAgent,
    userNavigated: navigated === null ? null : navigated === 'true',
    script: blocked ? 'blocked' : 'ran',
    dayList: strings(row[42]),
  };
}

/** A `profiles` row (see `profilesSql`); a visitor without a person reads as nothing stored. */
function storedOf(row: unknown[] | undefined): Stored {
  const r = row ?? [];
  return {
    owner: r[1] === 'true',
    kind: raw(r[2]),
    why: raw(r[3]),
    mine: raw(r[4]),
    loyalty: raw(r[5]),
    reads: raw(r[6]),
    depth: raw(r[7]),
    source: raw(r[8]),
    netName: raw(r[9]),
    netKind: raw(r[10]),
    netAsn: raw(r[11]),
    netOrg: raw(r[12]),
    script: raw(r[26]),
  };
}

function factsOf(row: unknown[] | undefined): Facts {
  const r = row ?? [];
  return {
    model: text(r[13]),
    platformVersion: text(r[14]),
    arch: text(r[15]),
    gpu: text(r[16]),
    memoryGb: text(r[17]),
    cores: text(r[18]),
    languages: text(r[19]),
    connection: text(r[20]),
    touchPoints: text(r[21]),
    pixelRatio: text(r[22]),
    fpId: text(r[23]),
    fpConfidence: text(r[24]),
    webrtcIps: text(r[25]),
  };
}

/**
 * The first `REAL_IPS_MAX` public addresses in a `webrtc_ips` value other than
 * `ip`. The browser writes the value through the public token, so a forged
 * list of hundreds must not become hundreds of lookups.
 */
function realIpsOf(webrtcIps: string | null, ip: string | null): string[] {
  const found = new Set<string>();
  for (const part of (webrtcIps ?? '').split(',')) {
    const a = part.trim();
    if (a !== ip && isPublicAddress(a)) found.add(a);
    if (found.size === REAL_IPS_MAX) break;
  }
  return [...found];
}

function storedNetwork(stored: Stored): Network | null {
  if (stored.netName === null || !NETWORK_KINDS.includes(stored.netKind ?? ''))
    return null;
  return {
    name: stored.netName,
    kind: stored.netKind as NetworkKind,
    asn: text(stored.netAsn),
    org: text(stored.netOrg),
  };
}

/**
 * `reading` rows `[id, path, seconds, depth]` per visitor; a folded id's rows
 * count for the id it folds into (`into`), seconds summed and the furthest
 * scroll kept per page.
 */
function readingById(
  rows: unknown[][],
  into?: ReadonlyMap<string, string>
): Map<string, Reading[]> {
  const by = new Map<string, Map<string, Reading>>();
  for (const [id, path, seconds, depth] of rows) {
    const p = text(path);
    if (p === null) continue;
    const key = into?.get(String(id)) ?? String(id);
    const pages = by.get(key) ?? new Map<string, Reading>();
    const had = pages.get(p);
    const d = numberOrNull(depth);
    pages.set(p, {
      path: p,
      seconds: count(seconds) + (had?.seconds ?? 0),
      depth:
        had === undefined || had.depth === null || d === null
          ? (d ?? had?.depth ?? null)
          : Math.max(had.depth, d),
    });
    by.set(key, pages);
  }
  return new Map([...by].map(([id, pages]) => [id, [...pages.values()]]));
}

/** `CHROME_SQL` rows `[month, newest]`. */
const chromeMonths = (rows: unknown[][]): ChromeMonth[] =>
  rows.flatMap(([month, version]) => {
    const v = numberOrNull(version);
    return text(month) === null || v === null
      ? []
      : [{ month: String(month), version: v }];
  });

/** How a visitor first arrived: `[channel, domain, seconds]`. */
type Arrival = [unknown, unknown, unknown];

/**
 * `arrivalsSql` rows per visitor. A folded id's sessions count for the id it
 * folds into (`into`): seconds summed, and the arrival is that of the id
 * first seen earliest (`firstSeen`, epoch ms).
 */
function arrivalsById(
  rows: unknown[][],
  into: ReadonlyMap<string, string>,
  firstSeen: ReadonlyMap<string, number>
): Map<string, Arrival> {
  const by = new Map<string, { arrival: Arrival; first: number }>();
  for (const [id, channel, domain, seconds] of rows) {
    const key = into.get(String(id)) ?? String(id);
    const first = firstSeen.get(String(id)) ?? Infinity;
    const had = by.get(key);
    if (!had) {
      by.set(key, { arrival: [channel, domain, seconds], first });
      continue;
    }
    const earlier = first < had.first;
    by.set(key, {
      arrival: [
        earlier ? channel : had.arrival[0],
        earlier ? domain : had.arrival[1],
        count(had.arrival[2]) + count(seconds),
      ],
      first: Math.min(first, had.first),
    });
  }
  return new Map([...by].map(([id, { arrival }]) => [id, arrival]));
}

/**
 * One visitor out of an id and the ids folded into it, `group` newest first:
 * counts summed, lists joined, earliest first seen, and the latest of each
 * kind of fact. The script ran when it ran for any of them, and then the page
 * views and visits are the script's, as for any reader the script counted
 * (the server's page view of a restored load is the script's first one under
 * the surviving id). Device facts come from the newest id the script ran for,
 * the place from the newest id with an address, and the user agent from the
 * newest with a server page view.
 */
function mergeBases(id: string, group: Base[]): Base {
  const ran = group.filter((b) => b.script === 'ran');
  const counted = ran.length > 0 ? ran : group;
  const place = group.find((b) => b.ip !== null) ?? group[0];
  const server = group.find((b) => b.userAgent !== null) ?? group[0];
  const dayList = [...new Set(group.flatMap((b) => b.dayList))];
  return {
    ...counted[0],
    id,
    firstSeen: group.reduce(
      (first, b) => (Date.parse(b.firstSeen) < Date.parse(first) ? b.firstSeen : first),
      group[0].firstSeen
    ),
    lastSeen: group[0].lastSeen,
    current: group.some((b) => b.current),
    sessions: counted.reduce((n, b) => n + b.sessions, 0),
    days: Math.max(dayList.length, ...group.map((b) => b.days)),
    views: counted.reduce((n, b) => n + b.views, 0),
    clicks: group.reduce((n, b) => n + b.clicks, 0),
    ip: place.ip,
    city: place.city,
    region: place.region,
    countryCode: place.countryCode,
    country: place.country,
    geoZone: place.geoZone,
    placeRadiusKm: place.placeRadiusKm,
    lat: place.lat,
    lon: place.lon,
    postal: place.postal,
    edge: (group.find((b) => Object.values(b.edge).some((v) => v !== null)) ?? group[0])
      .edge,
    paths: [...new Set(group.flatMap((b) => b.paths))],
    shared: [...new Set(group.flatMap((b) => b.shared))],
    serverViews: group.reduce((n, b) => n + b.serverViews, 0),
    browserEvents: group.reduce((n, b) => n + b.browserEvents, 0),
    userAgent: server.userAgent,
    userNavigated: server.userNavigated,
    script: ran.length > 0 ? 'ran' : 'blocked',
    dayList,
  };
}

/**
 * Folds every id a restore replaced into the id it folds into (`into`), so one
 * browser is one visitor. `bases` and the result are newest first; `folded`
 * holds, per surviving id, the ids folded into it.
 */
function foldBases(
  bases: Base[],
  into: ReadonlyMap<string, string>
): { bases: Base[]; folded: Map<string, string[]> } {
  const groups = new Map<string, Base[]>();
  for (const b of bases) {
    const id = into.get(b.id) ?? b.id;
    const group = groups.get(id);
    if (group) group.push(b);
    else groups.set(id, [b]);
  }
  const folded = new Map<string, string[]>();
  const merged = [...groups].map(([id, group]) => {
    if (group.length === 1) return group[0];
    folded.set(
      id,
      group.flatMap((b) => (b.id === id ? [] : [b.id]))
    );
    return mergeBases(id, group);
  });
  return { bases: merged, folded };
}

/** What the census knows about addresses this load. */
type Addresses = {
  networks: Map<string, Network>;
  /** Addresses the server itself saw the owner on (lib/visitors/owner.ts). */
  owned: Set<string>;
};

/**
 * Fills in everything the census works out about one visitor. Behind a VPN or
 * data centre, the first real address with a known network that hides
 * nothing replaces the latest address's network. `pages` are the site's own
 * (lib/dashboard/page-titles.ts `sitePages`), null when unread this load.
 */
function complete(
  base: Base,
  profile: unknown[] | undefined,
  reading: Reading[],
  arrival: Arrival | undefined,
  { networks, owned }: Addresses,
  newestChrome: number | null,
  pages: ReadonlySet<string> | null
): Visitor {
  const head = {
    ...base,
    sitePage: pages ? base.paths.some((path) => pages.has(path)) : null,
  };
  const stored = storedOf(profile);
  const facts = factsOf(profile);
  const seen = (base.ip && networks.get(base.ip)) || storedNetwork(stored);
  const realIps = realIpsOf(facts.webrtcIps, base.ip);
  const realIp =
    seen && HIDING.includes(seen.kind)
      ? (realIps.find((ip) => {
          const kind = networks.get(ip)?.kind;
          return kind !== undefined && !HIDING.includes(kind);
        }) ?? null)
      : null;
  const network = realIp ? networks.get(realIp)! : seen;
  // Only addresses the server saw the owner on: a browser's owner mark can be
  // forged, and would otherwise hide everyone on the forger's line.
  const sharedKinds = base.shared
    .filter((ip) => owned.has(ip))
    .map((ip) => networks.get(ip)?.kind);
  // A home or office line only: carriers and relays put strangers behind one
  // address. An address with no lookup this load keeps the stored answer.
  const mine: Mine = stored.owner
    ? 'you'
    : sharedKinds.includes('line') ||
        (sharedKinds.includes(undefined) && stored.mine === 'probably you')
      ? 'probably you'
      : null;
  return {
    ...head,
    osVersion: osVersionOf({ ...base, facts }),
    stored,
    network,
    realIps,
    realIp,
    via: realIp ? seen : null,
    sameAs: [],
    verdict: judge(head, network, newestChrome),
    mine,
    reading,
    source: sourceOf(text(arrival?.[0])),
    sourceSite: sourceSiteOf(text(arrival?.[1])),
    seconds: count(arrival?.[2]),
    loyalty: loyaltyOf(base.days),
    reads: readsOf(reading, base.paths),
    depth: depthOf(reading),
    facts,
  };
}

/**
 * Networks of every latest and shared address, and which shared ones are the
 * owner's; then, for visitors whose latest address hides them (a VPN or data
 * centre), the networks of the real addresses WebRTC saw.
 */
async function addressesOf(
  bases: Base[],
  profileById: Map<string, unknown[]>
): Promise<Addresses> {
  const [networks, owned] = await Promise.all([
    lookupNetworks(bases.flatMap((b) => (b.ip ? [b.ip, ...b.shared] : b.shared))),
    ownerAddresses(bases.flatMap((b) => b.shared)),
  ]);
  const real = bases.flatMap((b) => {
    const profile = profileById.get(b.id);
    const kind =
      (b.ip && networks.get(b.ip)?.kind) || storedNetwork(storedOf(profile))?.kind;
    return kind && HIDING.includes(kind)
      ? realIpsOf(factsOf(profile).webrtcIps, b.ip)
      : [];
  });
  if (real.length > 0) {
    for (const [ip, network] of await lookupNetworks(real)) networks.set(ip, network);
  }
  return { networks, owned };
}

/**
 * Links the census's visitors into people (lib/visitors/links.ts) from the
 * `linksSql` rows `[id, ip, webrtcIps, replaced]`, a folded id's addresses
 * counting for the id it folds into (`into`): each gets its other ids, and
 * its loyalty by the days of the whole set.
 */
function linkPeople(
  visitors: Visitor[],
  rows: unknown[][],
  into: ReadonlyMap<string, string>
): Visitor[] {
  const addresses = new Map<string, Set<string>>();
  for (const [id, ip, webrtc] of rows) {
    const key = into.get(String(id)) ?? String(id);
    const set = addresses.get(key) ?? new Set<string>();
    const ipText = text(ip);
    if (ipText) set.add(ipText);
    for (const a of realIpsOf(text(webrtc), null)) set.add(a);
    addresses.set(key, set);
  }
  const nodes: LinkNode[] = visitors.map((v) => {
    const own = addresses.get(v.id) ?? new Set<string>();
    for (const a of [v.ip, ...v.shared, ...v.realIps]) if (a) own.add(a);
    const device = deviceWords(v);
    return {
      id: v.id,
      fpId: v.facts.fpId,
      apple: device.startsWith('iphone') || device.startsWith('ipad'),
      mine: v.mine !== null,
      addresses: [...own],
      line: v.network?.kind === 'line' ? v.network.name : null,
      days: v.dayList,
    };
  });
  const links = linkVisitors(nodes);
  return visitors.map((v) => {
    const link = links.get(v.id)!;
    if (link.sameAs.length === 0) return v;
    return {
      ...v,
      sameAs: link.sameAs,
      loyalty: loyaltyOf(Math.max(v.days, link.days)),
    };
  });
}

// --- the census --------------------------------------------------------------

// A cold census scan takes 7 to 10 s on the live project, past a card's 10 s
// limit. Two queries run one after the other, so the census can take 40 s.
const CENSUS_TIMEOUT_MS = 20_000;

/**
 * Everyone seen in the range or the period before it, each browser once (ids
 * a restore replaced folded into the surviving id), judged and linked into
 * people. Four queries run together; the small Chrome one follows the
 * profiles and the links one follows the reading, so no more than four are
 * open at once. One lookup call covers every latest and shared address, and a
 * second the real addresses behind VPNs. A failed query rejects. `pages` are
 * the site's own (`sitePages`), null when they could not be read.
 */
export async function takeCensus(
  env: PostHogQueryEnv,
  range: AnalyticsRange,
  pages: ReadonlySet<string> | null
): Promise<Census> {
  const ask = (sql: string) => runHogQL(env, sql, {}, CENSUS_TIMEOUT_MS);
  const [seen, [profiles, chrome], [reading, linkRows], arrivals] = await Promise.all([
    ask(seenSql(range)),
    ask(profilesSql()).then(async (rows) => [rows, await ask(CHROME_SQL)] as const),
    ask(readingSql(range)).then(
      async (rows) => [rows, await ask(linksSql(range))] as const
    ),
    ask(arrivalsSql()),
  ]);
  const all = seen.map(baseOf);
  // `[restored id, replaced id]` from the `vid_restored` rows.
  const restores = linkRows.flatMap(([id, , , replaced]) => {
    const old = text(replaced);
    return old ? [[String(id), old] as const] : [];
  });
  const into = foldRestores(
    all.map((b) => b.id),
    restores
  );
  const { bases, folded } = foldBases(all, into);
  const profileById = new Map(profiles.map((r) => [String(r[0]), r]));
  const known = await addressesOf(bases, profileById);
  const readings = readingById(reading, into);
  const arrivalById = arrivalsById(
    arrivals,
    into,
    new Map(all.map((b) => [b.id, Date.parse(b.firstSeen)]))
  );
  const newest = newestChromeByMonth(chromeMonths(chrome));
  const visitors = linkPeople(
    bases.map((b) =>
      complete(
        b,
        profileById.get(b.id),
        readings.get(b.id) ?? [],
        arrivalById.get(b.id),
        known,
        newest(b.lastSeen),
        pages
      )
    ),
    linkRows,
    into
  );
  const now = nowOf(seen[0]);
  // A folded id never gets labels of its own: it is pending for as long as
  // the id it folds into is left out.
  const pendingIds = (v: Visitor, stored: boolean) => [
    ...(stored ? [] : [v.id]),
    ...(folded.get(v.id) ?? []),
  ];
  return {
    now,
    visitors,
    serverSince: serverSinceOf(seen, range, now),
    pending: {
      automated: visitors
        .filter((v) => v.verdict.kind === 'automated')
        .flatMap((v) => pendingIds(v, v.stored.kind === 'automated')),
      mine: visitors
        .filter((v) => v.mine)
        .flatMap((v) => pendingIds(v, v.stored.mine === v.mine)),
    },
  };
}

/** What the cards leave out: stored labels plus the census's pending ids. */
export function audienceOf(census: Census | null, mine: boolean): Audience {
  if (!census) return { mine, pending: [] };
  return {
    mine,
    pending: [...census.pending.automated, ...(mine ? [] : census.pending.mine)],
  };
}

/** Every server-written property's value for a visitor; `net_*` only with a known network. */
function labelsOf(v: Visitor): Record<string, string> {
  const labels: Record<string, string> = {
    visitor_kind: v.verdict.kind,
    visitor_why: v.verdict.why,
    visitor_mine: v.mine ?? '',
    visitor_loyalty: v.loyalty,
    visitor_reads: v.reads,
    visitor_depth: v.depth,
    visitor_source: v.source,
    visitor_script: v.script,
  };
  if (v.network) {
    labels.net_name = v.network.name;
    labels.net_kind = v.network.kind;
    labels.net_asn = v.network.asn ?? '';
    if (v.network.org) labels.net_org = v.network.org;
  }
  return labels;
}

const STORED_KEY: Record<string, keyof Stored> = {
  visitor_kind: 'kind',
  visitor_why: 'why',
  visitor_mine: 'mine',
  visitor_loyalty: 'loyalty',
  visitor_reads: 'reads',
  visitor_depth: 'depth',
  visitor_source: 'source',
  visitor_script: 'script',
  net_name: 'netName',
  net_kind: 'netKind',
  net_asn: 'netAsn',
  net_org: 'netOrg',
};

type SentStore = {
  mget(...keys: string[]): Promise<unknown[]>;
  set(key: string, value: string, opts: { ex: number }): Promise<unknown>;
};

/**
 * Writes the census's labels to PostHog: only the keys that differ from the
 * stored ones, skipping a visitor whose changes are exactly what was last sent
 * (remembered in Redis for 7 days), newest visitors first, at most 500 a load
 * (the rest follow on later loads). Without Redis, or when it fails, every
 * change is sent. True when nothing needed saving or PostHog took it. Never throws.
 */
export async function saveLabels(census: Census): Promise<boolean> {
  try {
    const wanted: (PersonUpdate & { hash: string })[] = [];
    const newestFirst = [...census.visitors].sort(
      (a, b) => Date.parse(b.lastSeen) - Date.parse(a.lastSeen)
    );
    for (const v of newestFirst) {
      const set: Record<string, string> = {};
      for (const [key, value] of Object.entries(labelsOf(v))) {
        if (v.stored[STORED_KEY[key]] !== value) set[key] = value;
      }
      if (Object.keys(set).length === 0) continue;
      const hash = createHash('sha256')
        .update(JSON.stringify(set))
        .digest('hex')
        .slice(0, 16);
      wanted.push({ id: v.id, set, hash });
    }
    if (wanted.length === 0) return true;

    const store = redis as SentStore | null;
    let memoWorks = store !== null;
    let updates = wanted;
    if (store) {
      try {
        const sent = await store.mget(...wanted.map((u) => `visitors:sent:${u.id}`));
        updates = wanted.filter((u, i) => String(sent[i]) !== u.hash);
      } catch (err) {
        console.error(
          `analytics: label memo not read (${err instanceof Error ? err.name : 'error'})`
        );
        memoWorks = false;
      }
    }
    updates = updates.slice(0, SAVE_MAX);
    if (updates.length === 0) return true;
    const saved = await setPersonProperties(updates.map(({ id, set }) => ({ id, set })));
    if (saved && store && memoWorks) {
      try {
        for (let i = 0; i < updates.length; i += SENT_WRITES_AT_ONCE) {
          await Promise.all(
            updates
              .slice(i, i + SENT_WRITES_AT_ONCE)
              .map((u) =>
                store.set(`visitors:sent:${u.id}`, u.hash, { ex: SENT_SECONDS })
              )
          );
        }
      } catch (err) {
        console.error(
          `analytics: label memo not written (${err instanceof Error ? err.name : 'error'})`
        );
      }
    }
    return saved;
  } catch (err) {
    console.error(
      `analytics: labels not saved (${err instanceof Error ? err.name : 'unknown'})`
    );
    return false;
  }
}

// --- one visitor -------------------------------------------------------------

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
 * One visitor, all-time, with each visit's steps; null when PostHog has no
 * events for the id. The id travels only as a query value. `pages` as for
 * `takeCensus`.
 */
export async function fetchVisitor(
  env: PostHogQueryEnv,
  id: string,
  pages: ReadonlySet<string> | null
): Promise<{ visitor: Visitor; visits: Visit[]; now: string } | null> {
  const values = { id };
  const [seen, reading, profiles, timeline, sessions, [recordings, chrome]] =
    await Promise.all([
      runHogQL(env, seenSql('one'), values),
      runHogQL(env, readingSql('one'), values),
      runHogQL(env, profilesSql('one'), values),
      runHogQL(env, TIMELINE_SQL, values),
      runHogQL(env, SESSIONS_SQL, values),
      // The Chrome reference follows the small recordings query rather than
      // opening a seventh at once.
      runHogQL(env, RECORDINGS_SQL, values).then(
        async (rows) => [rows, await runHogQL(env, CHROME_SQL)] as const
      ),
    ]);
  const row = seen[0];
  if (!row) return null;
  const base = baseOf(row);
  const profileById = new Map(profiles.map((r) => [String(r[0]), r]));
  // Sessions come newest first: the last is how they first arrived.
  const first = sessions.at(-1);
  const arrival: Arrival | undefined = first
    ? [first[3], first[4], sessions.reduce((sum, s) => sum + count(s[2]), 0)]
    : undefined;
  const visitor = complete(
    base,
    profiles[0],
    readingById(reading).get(base.id) ?? [],
    arrival,
    await addressesOf([base], profileById),
    newestChromeByMonth(chromeMonths(chrome))(base.lastSeen),
    pages
  );
  return {
    visitor,
    visits: visitsOf(timeline, sessions, recordings),
    now: nowOf(row),
  };
}
