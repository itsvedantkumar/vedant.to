// Who came: every visitor seen in a range and the period before it, with the
// owner's own visitors and the automated ones told apart, and each sorted into
// the groups the analytics cards show. Worked out on every admin page load from
// PostHog's events (the source of truth) and written back to PostHog as person
// properties, so its own screens and the cards' SQL can leave the same people
// out. Labels the stored copy does not know yet travel as `pending` ids.
import { createHash } from 'node:crypto';
import { runHogQL, type Audience, type PostHogQueryEnv } from '@/lib/posthog/query';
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
  loyaltyOf,
  readsOf,
  sourceOf,
  sourceSiteOf,
} from '@/lib/visitors/labels';
import { lookupNetworks, type Network, type NetworkKind } from '@/lib/visitors/network';
import { ownerAddresses } from '@/lib/visitors/owner';
import {
  CHROME_SQL,
  RECORDINGS_SQL,
  SESSIONS_SQL,
  TIMELINE_SQL,
  arrivalsSql,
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
};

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
  device: string | null;
  os: string | null;
  osVersion: string | null;
  language: string | null;
  screenWidth: number | null;
  screenHeight: number | null;
  webviewApp: string | null;
  botName: string | null;
  /** Up to 40 paths viewed. */
  paths: string[];
  /** Up to five addresses used on a day the owner's browsers used them. */
  shared: string[];
  stored: Stored;
  network: Network | null;
  verdict: Verdict;
  mine: Mine;
  reading: Reading[];
  /** How they first arrived, in `CHANNELS` words, else `other`. */
  source: string;
  /** The site they first came from, or `direct`. */
  sourceSite: string;
  /** All their visits' length summed. */
  seconds: number;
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
  steps: Step[];
};

export type Census = {
  /** PostHog's clock, with the project's offset. */
  now: string;
  /** Newest first. */
  visitors: Visitor[];
  /** Ids the cards must leave out though PostHog's stored labels do not say so yet. */
  pending: { automated: string[]; mine: string[] };
};

const SAVE_MAX = 500;
// PostHog applies a $set to its persons table minutes later, so the stored
// labels read back stay stale in between; what was last sent per visitor is
// kept here so loads in that gap do not send (and bill) the same $set again.
const SENT_SECONDS = 7 * 86_400;
const SENT_WRITES_AT_ONCE = 50;
const COPY_MAX = 80;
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
  | 'network'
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

/** A `seen` row (see `seenSql` for the column order). */
function baseOf(row: unknown[]): Base {
  return {
    id: String(row[0]),
    firstSeen: String(row[1]),
    lastSeen: String(row[2]),
    current: row[3] === true || Number(row[3]) === 1,
    sessions: count(row[4]),
    days: count(row[5]),
    views: count(row[6]),
    clicks: count(row[7]),
    ip: text(row[8]),
    city: text(row[9]),
    region: text(row[10]),
    countryCode: text(row[11]),
    country: text(row[12]),
    geoZone: text(row[13]),
    zone: text(row[14]),
    deviceType: text(row[15]),
    device: text(row[16]),
    os: text(row[17]),
    osVersion: text(row[18]),
    browser: text(row[19]),
    browserVersion: numberOrNull(row[20]),
    language: text(row[21]),
    screenWidth: numberOrNull(row[22]),
    screenHeight: numberOrNull(row[23]),
    webviewApp: text(row[24]),
    traffic: text(row[25]),
    botName: text(row[26]),
    paths: strings(row[27]),
    shared: strings(row[28]),
    placeRadiusKm: numberOrNull(row[29]),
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
  };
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

/** `reading` rows `[id, path, seconds, depth]` per visitor. */
function readingById(rows: unknown[][]): Map<string, Reading[]> {
  const by = new Map<string, Reading[]>();
  for (const [id, path, seconds, depth] of rows) {
    const p = text(path);
    if (p === null) continue;
    const list = by.get(String(id)) ?? [];
    list.push({ path: p, seconds: count(seconds), depth: numberOrNull(depth) });
    by.set(String(id), list);
  }
  return by;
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

/** What the census knows about addresses this load. */
type Addresses = {
  networks: Map<string, Network>;
  /** Addresses the server itself saw the owner on (lib/visitors/owner.ts). */
  owned: Set<string>;
};

/** Fills in everything the census works out about one visitor. */
function complete(
  base: Base,
  profile: unknown[] | undefined,
  reading: Reading[],
  arrival: Arrival | undefined,
  { networks, owned }: Addresses,
  newestChrome: number | null
): Visitor {
  const stored = storedOf(profile);
  const network = (base.ip && networks.get(base.ip)) || storedNetwork(stored);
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
    ...base,
    stored,
    network,
    verdict: judge(base, network, newestChrome),
    mine,
    reading,
    source: sourceOf(text(arrival?.[0])),
    sourceSite: sourceSiteOf(text(arrival?.[1])),
    seconds: count(arrival?.[2]),
    loyalty: loyaltyOf(base.days),
    reads: readsOf(reading, base.paths),
    depth: depthOf(reading),
    facts: factsOf(profile),
  };
}

/** Networks of every latest and shared address, and which shared ones are the owner's. */
async function addressesOf(bases: Base[]): Promise<Addresses> {
  const [networks, owned] = await Promise.all([
    lookupNetworks(bases.flatMap((b) => (b.ip ? [b.ip, ...b.shared] : b.shared))),
    ownerAddresses(bases.flatMap((b) => b.shared)),
  ]);
  return { networks, owned };
}

// --- the census --------------------------------------------------------------

/**
 * Everyone seen in the range or the period before it, judged. Four queries
 * run together and the small Chrome one follows the profiles, so no more than
 * four are open at once; one lookup call covers every latest and shared
 * address. A failed query rejects.
 */
export async function takeCensus(
  env: PostHogQueryEnv,
  range: AnalyticsRange
): Promise<Census> {
  const [seen, [profiles, chrome], reading, arrivals] = await Promise.all([
    runHogQL(env, seenSql(range)),
    runHogQL(env, profilesSql()).then(
      async (rows) => [rows, await runHogQL(env, CHROME_SQL)] as const
    ),
    runHogQL(env, readingSql(range)),
    runHogQL(env, arrivalsSql()),
  ]);
  const bases = seen.map(baseOf);
  const known = await addressesOf(bases);
  const profileById = new Map(profiles.map((r) => [String(r[0]), r]));
  const readings = readingById(reading);
  const arrivalById = new Map(
    arrivals.map((r) => [String(r[0]), [r[1], r[2], r[3]] as Arrival])
  );
  const newest = newestChromeByMonth(chromeMonths(chrome));
  const visitors = bases.map((b) =>
    complete(
      b,
      profileById.get(b.id),
      readings.get(b.id) ?? [],
      arrivalById.get(b.id),
      known,
      newest(b.lastSeen)
    )
  );
  return {
    now: text(seen[0]?.[30]) ?? new Date().toISOString(),
    visitors,
    pending: {
      automated: visitors
        .filter((v) => v.verdict.kind === 'automated' && v.stored.kind !== 'automated')
        .map((v) => v.id),
      mine: visitors.filter((v) => v.mine && v.stored.mine !== v.mine).map((v) => v.id),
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
 * One visitor's visits, newest first. Per session, events oldest first: a page
 * view opens a page step; a later event naming that page as the one just left
 * fills its time and scroll; outbound clicks and copied text add their steps.
 */
function visitsOf(
  timeline: unknown[][],
  sessions: unknown[][],
  recordings: unknown[][]
): Visit[] {
  const recorded = new Set(recordings.map((r) => String(r[0])));
  const sessionById = new Map(sessions.map((r) => [String(r[0]), r]));
  const visits = new Map<string, { visit: Visit; open: Step | null; last: string }>();
  for (const [ts, event, sid, path, prevPath, prevSeconds, prevDepth, url, copied] of [
    ...timeline,
  ].reverse()) {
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
 * events for the id. The id travels only as a query value.
 */
export async function fetchVisitor(
  env: PostHogQueryEnv,
  id: string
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
    await addressesOf([base]),
    newestChromeByMonth(chromeMonths(chrome))(base.lastSeen)
  );
  return {
    visitor,
    visits: visitsOf(timeline, sessions, recordings),
    now: text(row[30]) ?? new Date().toISOString(),
  };
}
