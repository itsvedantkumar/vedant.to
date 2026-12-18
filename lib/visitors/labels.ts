// Groups, tags and words for visitors. Pure: the census sorts each visitor into
// loyalty, reads and depth groups with these rules, and the screens print the
// words. viewOf picks who a page counts: current people, the owner's own
// visitors only when asked for.
import { CHANNELS, siteLabel, type LabelCount } from '@/lib/posthog/query';
import type { Depth, Facts, Loyalty, Reading, Visitor } from '@/lib/visitors/census';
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

/**
 * iPhone models by screen size in CSS pixels, portrait (narrow × tall). Safari
 * never reports the model, so the screen size is the most precise signal there
 * is: models that share a size are all named.
 */
export const IPHONE_SCREENS: Readonly<Record<string, string>> = {
  '402x874': 'iphone 16 pro / 17 / 17 pro',
  '440x956': 'iphone 16 pro max / 17 pro max',
  '420x912': 'iphone air',
  '393x852': 'iphone 14 pro / 15 / 15 pro / 16',
  '430x932': 'iphone 14 pro max / 15 plus / 15 pro max / 16 plus',
  '390x844': 'iphone 12 / 12 pro / 13 / 13 pro / 14 / 16e',
  '428x926': 'iphone 12 pro max / 13 pro max / 14 plus',
  '375x812': 'iphone x / xs / 11 pro / 12 mini / 13 mini',
  '414x896': 'iphone xr / xs max / 11 / 11 pro max',
  '375x667': 'iphone se / 6s / 7 / 8',
  '414x736': 'iphone 6s plus / 7 plus / 8 plus',
  '320x568': 'iphone se (1st) / 5s',
};

/** An Apple chip in a WebGL renderer string; Safari says only `Apple GPU`. */
const APPLE_CHIP = /Apple (M\d+(?: (?:Pro|Max|Ultra))?)/;

type DeviceSource = Pick<
  Visitor,
  'device' | 'os' | 'deviceType' | 'screenWidth' | 'screenHeight'
> & { facts: Pick<Facts, 'model' | 'gpu' | 'touchPoints'> };

/**
 * What kind of device, as precisely as the browser lets on: an iPhone by its
 * screen size, a Mac by its chip when the GPU string names it, an Android
 * device by the model its browser reports.
 */
export function deviceWords(visitor: DeviceSource): string {
  const { device, os, deviceType, facts, screenWidth: w, screenHeight: h } = visitor;
  if (device === 'iPhone' || (os === 'iOS' && deviceType === 'Mobile')) {
    const size = w && h ? `${Math.min(w, h)}x${Math.max(w, h)}` : '';
    return IPHONE_SCREENS[size] ?? 'iphone';
  }
  if (device === 'iPad' || (os === 'iOS' && deviceType === 'Tablet')) return 'ipad';
  const mac = os === 'Mac OS X' || os === 'macOS';
  // iPadOS Safari reports itself as a Mac; a Mac has no touch screen.
  if (mac && Number(facts.touchPoints) > 1) return 'ipad';
  if (os === 'Android' && (deviceType === 'Mobile' || deviceType === 'Tablet')) {
    const words = deviceType === 'Mobile' ? 'android phone' : 'android tablet';
    return facts.model ? `${words} (${facts.model.toLowerCase()})` : words;
  }
  if (mac) {
    const chip = facts.gpu?.match(APPLE_CHIP);
    return chip ? `mac (${chip[1].toLowerCase()})` : 'mac';
  }
  if (os === 'Windows') return 'windows pc';
  if (os === 'Linux') return 'linux pc';
  if (os === 'Chrome OS' || os === 'ChromeOS') return 'chromebook';
  if (deviceType === 'Mobile') return 'phone';
  if (deviceType === 'Tablet') return 'tablet';
  if (deviceType === 'Desktop') return 'computer';
  return 'unknown device';
}

/**
 * PostHog's GeoIP city counts only within this many km. Its own radius is 200
 * to 500 km on Indian mobile data, where its cities matched another database
 * for none of the visitors checked.
 */
export const CITY_RADIUS_KM = 50;

/** Where a visitor is, as far as it is known: `city` null when it is not. */
export type Place = {
  city: string | null;
  region: string | null;
  country: string | null;
  countryCode: string | null;
};

type PlaceSource = Pick<
  Visitor,
  'city' | 'region' | 'country' | 'countryCode' | 'placeRadiusKm' | 'network'
>;

/** proxycheck's district in brackets dropped: `Example City (Industrial Layout)` → `Example City`. */
const cityName = (city: string | null): string | null =>
  city?.replace(/\s*\(.*\)\s*$/, '').trim() || null;

/**
 * The place a visitor is shown at. proxycheck's place for the latest address
 * when it has one (it named the right city where PostHog's GeoIP named another
 * 500 km away); else PostHog's, its city only within `CITY_RADIUS_KM`. On
 * mobile data the city is never known: both name the carrier's hub.
 */
export function placeOf(visitor: PlaceSource): Place {
  const mobile = visitor.network?.kind === 'mobile';
  const at = visitor.network?.place;
  if (at) {
    return {
      city: mobile ? null : cityName(at.city),
      region: at.region,
      country: at.country,
      countryCode: at.countryCode,
    };
  }
  const radius = visitor.placeRadiusKm;
  const near = radius !== null && radius <= CITY_RADIUS_KM;
  return {
    city: near && !mobile ? visitor.city : null,
    region: visitor.region,
    country: visitor.country,
    countryCode: visitor.countryCode,
  };
}

/** The most common country code among the rows: the one a place need not name. */
export function homeCountryOf(visitors: readonly PlaceSource[]): string | null {
  const counts = new Map<string, number>();
  for (const v of visitors) {
    const { countryCode } = placeOf(v);
    if (countryCode) counts.set(countryCode, (counts.get(countryCode) ?? 0) + 1);
  }
  let best: string | null = null;
  for (const [code, n] of counts) if (best === null || n > counts.get(best)!) best = code;
  return best;
}

/**
 * The known city; else `<region>, city unknown`; with `, <cc>` either way when
 * abroad. Without a region, the country; else `somewhere`.
 */
export function placeWords(visitor: PlaceSource, homeCountry: string | null): string {
  const { city, region, country, countryCode } = placeOf(visitor);
  const abroad =
    countryCode && countryCode !== homeCountry ? `, ${countryCode.toLowerCase()}` : '';
  if (city) return `${city.toLowerCase()}${abroad}`;
  if (region) return `${region.toLowerCase()}, city unknown${abroad}`;
  return country ? country.toLowerCase() : 'somewhere';
}

// Kind, neutral words only: a visitor's name is shown beside what they read.
const ADJECTIVES = [
  'amber',
  'bright',
  'brisk',
  'calm',
  'candid',
  'clever',
  'cosy',
  'curious',
  'dapper',
  'eager',
  'early',
  'easy',
  'fair',
  'fond',
  'gentle',
  'glad',
  'golden',
  'good',
  'grand',
  'happy',
  'hardy',
  'honest',
  'humble',
  'jolly',
  'keen',
  'kind',
  'lively',
  'loyal',
  'lucky',
  'mellow',
  'merry',
  'mild',
  'modest',
  'neat',
  'nimble',
  'noble',
  'patient',
  'plucky',
  'polite',
  'proud',
  'quick',
  'quiet',
  'ready',
  'rosy',
  'shy',
  'silver',
  'sleek',
  'snug',
  'sober',
  'steady',
  'sunny',
  'swift',
  'tidy',
  'tender',
  'thrifty',
  'true',
  'warm',
  'wise',
  'witty',
  'young',
  'zesty',
  'breezy',
  'cheery',
  'deft',
] as const;

const ANIMALS = [
  'badger',
  'bat',
  'bear',
  'beaver',
  'bee',
  'bison',
  'crane',
  'crow',
  'deer',
  'dolphin',
  'dove',
  'duck',
  'eagle',
  'egret',
  'elk',
  'falcon',
  'finch',
  'fox',
  'frog',
  'gecko',
  'goat',
  'goose',
  'hare',
  'hawk',
  'heron',
  'horse',
  'ibis',
  'koala',
  'lark',
  'lemur',
  'lion',
  'llama',
  'lynx',
  'magpie',
  'marten',
  'mole',
  'moose',
  'moth',
  'newt',
  'otter',
  'owl',
  'panda',
  'parrot',
  'pelican',
  'puffin',
  'quail',
  'rabbit',
  'raven',
  'robin',
  'seal',
  'sparrow',
  'squirrel',
  'stork',
  'swan',
  'tiger',
  'toad',
  'turtle',
  'walrus',
  'whale',
  'wolf',
  'wombat',
  'wren',
  'yak',
  'zebra',
] as const;

/**
 * A short name for a visitor that stays the same on every load: FNV-1a of the
 * PostHog id picks an adjective and an animal, e.g. `quiet-otter`. Not unique
 * (4,096 names); the id beside it on the visitor's page is.
 */
export function visitorName(id: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${ADJECTIVES[hash % ADJECTIVES.length]}-${ANIMALS[(hash >>> 6) % ANIMALS.length]}`;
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
