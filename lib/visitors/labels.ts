// Groups, tags and words for visitors. Pure: the census sorts each visitor into
// loyalty, reads and depth groups with these rules, and the screens print the
// words. viewOf picks who a page counts: current people, the owner's own
// visitors only when asked for.
import { CHANNELS, siteLabel, type LabelCount } from '@/lib/posthog/query';
import type { Depth, Loyalty, Reading, Visitor } from '@/lib/visitors/census';
import type { NetworkKind } from '@/lib/visitors/network';

export type GroupDim = 'loyalty' | 'reads' | 'depth' | 'network';
export type Group = { dim: GroupDim; value: string; label: string; people: number };
export type View = {
  /** The counted visitors after the group filter, newest `lastSeen` first. */
  rows: Visitor[];
  total: number;
  /** Counted over everyone in the view before the group filter; empty groups left out. */
  groups: Record<GroupDim, Group[]>;
  /** The five most common network names. */
  networks: LabelCount[];
  /** Current visitors left out: the owner's (people only) and automated ones. */
  left: { mine: number; automated: number };
};
export type Tag = 'you' | 'probably you' | 'regular' | 'came back';

const END_DEPTH = 0.9;
const END_SECONDS = 30;
const GLANCE_SECONDS = 15;

/** By distinct calendar days with events, all-time. */
export function loyaltyOf(days: number): Loyalty {
  if (days >= 3) return 'regular';
  return days === 2 ? 'came-back' : 'first-time';
}

const SECTION = /^[a-z0-9-]{1,40}$/;

/** `/` → `home`; else the first path segment, lowercased, or `other`. */
export function sectionOf(path: string): string {
  if (path === '/') return 'home';
  const first = path.split('/')[1]?.toLowerCase() ?? '';
  return SECTION.test(first) ? first : 'other';
}

/**
 * The non-home section read longest; without any seconds read, the
 * alphabetically first non-home section among the pages viewed; else `home`.
 */
export function readsOf(reading: readonly Reading[], paths: readonly string[]): string {
  const seconds = new Map<string, number>();
  for (const { path, seconds: s } of reading) {
    const section = sectionOf(path);
    if (section !== 'home' && s > 0)
      seconds.set(section, (seconds.get(section) ?? 0) + s);
  }
  if (seconds.size > 0) {
    return [...seconds].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0];
  }
  const viewed = paths
    .map(sectionOf)
    .filter((s) => s !== 'home')
    .sort();
  return viewed[0] ?? 'home';
}

/**
 * `end` when a page other than home was read to 90% for 30 seconds or more;
 * else `glance` under 15 seconds read in all; else `part`. Depth is 0 to 1.
 */
export function depthOf(reading: readonly Reading[]): Depth {
  const finished = reading.some(
    (r) =>
      r.path !== '/' &&
      r.depth !== null &&
      r.depth >= END_DEPTH &&
      r.seconds >= END_SECONDS
  );
  if (finished) return 'end';
  const total = reading.reduce((sum, r) => sum + r.seconds, 0);
  return total < GLANCE_SECONDS ? 'glance' : 'part';
}

/** A PostHog channel type in plain words (`CHANNELS`), else `other`. */
export function sourceOf(channel: string | null): string {
  return (channel && CHANNELS.get(channel)) || 'other';
}

/** The site a visitor first came from as a person would say it, or `direct`. */
export function sourceSiteOf(domain: string | null): string {
  return !domain || domain === '$direct' ? 'direct' : siteLabel(domain);
}

/** The one tag on a visitor's row, first match wins; null for none. */
export function tagOf(visitor: Pick<Visitor, 'mine' | 'loyalty'>): Tag | null {
  if (visitor.mine) return visitor.mine;
  if (visitor.loyalty === 'regular') return 'regular';
  return visitor.loyalty === 'came-back' ? 'came back' : null;
}

const KIND_WORDS: Record<NetworkKind, string> = {
  mobile: 'mobile data',
  line: 'home or office line',
  vpn: 'vpn or private relay',
  'data-centre': 'data centre',
  unknown: 'unknown',
};

const LABELS: Record<Exclude<GroupDim, 'reads'>, Record<string, string>> = {
  loyalty: { 'first-time': 'first time', 'came-back': 'came back', regular: 'regulars' },
  depth: { end: 'to the end', part: 'part of it', glance: 'a glance' },
  network: KIND_WORDS,
};

/** Group values in card order; `reads` is ordered by people instead. */
const ORDER: Record<Exclude<GroupDim, 'reads'>, readonly string[]> = {
  loyalty: ['first-time', 'came-back', 'regular'],
  depth: ['end', 'part', 'glance'],
  network: ['mobile', 'line', 'vpn', 'data-centre', 'unknown'],
};

/** A network kind in plain words. */
export function networkKindWords(kind: NetworkKind): string {
  return KIND_WORDS[kind];
}

/** A group's name on its card and the visitors list. */
export function groupLabel(dim: GroupDim, value: string): string {
  if (dim === 'reads') return value === 'home' ? 'home page only' : value;
  return Object.hasOwn(LABELS[dim], value) ? LABELS[dim][value] : value;
}

/** A visitor's value for a group dimension. */
function valueOf(visitor: Visitor, dim: GroupDim): string {
  if (dim === 'network') return visitor.network?.kind ?? 'unknown';
  return visitor[dim];
}

/** What kind of device, in plain words. */
export function deviceWords(
  visitor: Pick<Visitor, 'device' | 'os' | 'deviceType'>
): string {
  const { device, os, deviceType } = visitor;
  if (device === 'iPhone' || (os === 'iOS' && deviceType === 'Mobile')) return 'iphone';
  if (device === 'iPad' || (os === 'iOS' && deviceType === 'Tablet')) return 'ipad';
  if (os === 'Android' && deviceType === 'Mobile') return 'android phone';
  if (os === 'Android' && deviceType === 'Tablet') return 'android tablet';
  if (os === 'Mac OS X' || os === 'macOS') return 'mac';
  if (os === 'Windows') return 'windows pc';
  if (os === 'Linux') return 'linux pc';
  if (os === 'Chrome OS' || os === 'ChromeOS') return 'chromebook';
  if (deviceType === 'Mobile') return 'phone';
  if (deviceType === 'Tablet') return 'tablet';
  if (deviceType === 'Desktop') return 'computer';
  return 'unknown device';
}

/** The most common country code among the rows: the one a place need not name. */
export function homeCountryOf(
  visitors: readonly Pick<Visitor, 'countryCode'>[]
): string | null {
  const counts = new Map<string, number>();
  for (const { countryCode } of visitors) {
    if (countryCode) counts.set(countryCode, (counts.get(countryCode) ?? 0) + 1);
  }
  let best: string | null = null;
  for (const [code, n] of counts) if (best === null || n > counts.get(best)!) best = code;
  return best;
}

/** `city`, with `, <cc>` when abroad; else the country; else `somewhere`. */
export function placeWords(
  visitor: Pick<Visitor, 'city' | 'countryCode' | 'country'>,
  homeCountry: string | null
): string {
  const { city, countryCode, country } = visitor;
  if (city) {
    const abroad = countryCode && countryCode !== homeCountry;
    return abroad
      ? `${city.toLowerCase()}, ${countryCode.toLowerCase()}`
      : city.toLowerCase();
  }
  return country ? country.toLowerCase() : 'somewhere';
}

const MONTHS = [
  'jan',
  'feb',
  'mar',
  'apr',
  'may',
  'jun',
  'jul',
  'aug',
  'sep',
  'oct',
  'nov',
  'dec',
];
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** The wall-clock date of a PostHog timestamp as a UTC day number, from its own text. */
function dayNumber(iso: string): number {
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  return Date.UTC(y, m - 1, d) / DAY_MS;
}

/**
 * How long ago, as V would say it. Both are PostHog's own timestamps with the
 * project's offset: compared as instants, dates read from their wall-clock text.
 */
export function whenWords(iso: string, now: string): string {
  const ago = Date.parse(now) - Date.parse(iso);
  if (ago < HOUR_MS) return `${Math.max(1, Math.floor(ago / MINUTE_MS))}m ago`;
  if (ago < DAY_MS) return `${Math.floor(ago / HOUR_MS)}h ago`;
  if (dayNumber(now) - dayNumber(iso) === 1) return 'yesterday';
  return `${Number(iso.slice(8, 10))} ${MONTHS[Number(iso.slice(5, 7)) - 1]}`;
}

/**
 * The people a page counts and their groups. Population: current visitors
 * judged people, the owner's own only with `mine`. The group filter narrows
 * `rows` only; `groups` and `networks` describe the whole population.
 */
export function viewOf(
  visitors: readonly Visitor[],
  opts: { mine: boolean; group?: { dim: GroupDim; value: string } }
): View {
  const left = { mine: 0, automated: 0 };
  const population: Visitor[] = [];
  for (const v of visitors) {
    if (!v.current) continue;
    if (v.verdict.kind === 'automated') left.automated++;
    else {
      if (v.mine) left.mine++;
      if (opts.mine || v.mine === null) population.push(v);
    }
  }

  const groups = {} as Record<GroupDim, Group[]>;
  for (const dim of ['loyalty', 'reads', 'depth', 'network'] as const) {
    const people = new Map<string, number>();
    for (const v of population) {
      const value = valueOf(v, dim);
      people.set(value, (people.get(value) ?? 0) + 1);
    }
    const ordered =
      dim === 'reads'
        ? [...people.keys()].sort(
            (a, b) => people.get(b)! - people.get(a)! || a.localeCompare(b)
          )
        : ORDER[dim].filter((value) => people.has(value));
    groups[dim] = ordered.map((value) => ({
      dim,
      value,
      label: groupLabel(dim, value),
      people: people.get(value)!,
    }));
  }

  const names = new Map<string, number>();
  for (const v of population) {
    const name = v.network?.name;
    if (name) names.set(name, (names.get(name) ?? 0) + 1);
  }
  const networks = [...names]
    .map(([label, count]) => ({ label, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 5);

  const { group } = opts;
  const rows = population
    .filter((v) => !group || valueOf(v, group.dim) === group.value)
    .sort((a, b) => Date.parse(b.lastSeen) - Date.parse(a.lastSeen));
  return { rows, total: rows.length, groups, networks, left };
}
