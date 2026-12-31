// Groups, tags and words for visitors. Pure: the read (lib/visitors/read.ts)
// sorts each visitor into loyalty, reads and depth groups with these rules, and
// the screens print the words. viewOf picks who a page counts by the label
// decided at the visit: current readers, the owner's own visitors only when
// asked for.
import { CHANNELS, siteLabel, type LabelCount } from '@/lib/posthog/query';
import type { VisitorKind } from '@/lib/visitors/kind.mjs';
import type { NetworkKind } from '@/lib/visitors/network';
import type { Depth, Facts, Loyalty, Reading, Visitor } from '@/lib/visitors/read';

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
  /**
   * Current visitors by the kinds a reader view leaves out, counted whatever
   * the view: the owner's, automated, quick looks, and ids with no label yet.
   */
  left: { mine: number; automated: number; quick: number; unlabelled: number };
  /** Current readers, counted whatever the view. */
  readers: number;
};
export type Tag = 'you' | 'your wifi' | 'regular' | 'came back';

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
export function tagOf(
  visitor: Pick<Visitor, 'kind' | 'yourWifi' | 'loyalty'>
): Tag | null {
  if (visitor.kind === 'you') return 'you';
  if (visitor.yourWifi) return 'your wifi';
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

/**
 * Mac laptops by screen size in CSS pixels, as macOS sets it by default.
 * 1470 × 956 is the 13-inch MacBook Air from M2 on (2560 × 1664 panel,
 * https://support.apple.com/en-us/122209), seen on the owner's own
 * MacBook Air (Mac17,3, Apple M5). Apple's tech-spec pages give only each
 * panel's native resolution, not the size macOS reports, so no other size
 * is named until one is seen on a known Mac.
 */
export const MAC_SCREENS: Readonly<Record<string, string>> = {
  '1470x956': 'macbook air 13',
};

/**
 * The chip in a WebGL renderer string: `ANGLE (Qualcomm, Adreno (TM) 740,
 * OpenGL ES 3.2)` → `adreno 740`, `ANGLE (Apple, ANGLE Metal Renderer: Apple M2,
 * Unspecified Version)` → `apple m2`.
 */
export function gpuWords(raw: string): string {
  const angle = raw.match(/^ANGLE \((.*)\)$/);
  let chip = angle ? (angle[1].split(', ')[1] ?? angle[1]) : raw;
  chip = chip
    .replace(/^ANGLE [A-Za-z]+ Renderer: /, '')
    .replace(/\((TM|R)\)/gi, '')
    .replace(/\s+/g, ' ')
    .replace(/\(0x[0-9a-f]+\).*$/i, '')
    .replace(/ (Direct3D|OpenGL|Vulkan|Metal)\b.*$/i, '')
    .trim();
  return (chip || raw).toLowerCase();
}

type DeviceSource = Pick<Visitor, 'os' | 'deviceType' | 'screenWidth' | 'screenHeight'> &
  Partial<Pick<Visitor, 'script' | 'userAgent'>> & {
    facts: Pick<Facts, 'model' | 'gpu' | 'touchPoints'>;
  };

/** PostHog's own device, system and browser words, as `uaParts` gives them. */
export type UaParts = {
  browser: string | null;
  os: string | null;
  deviceType: 'Mobile' | 'Tablet' | 'Desktop' | null;
};

/**
 * The browser, system and kind of device a user agent names, in PostHog's own
 * words, so a reader the script never described counts beside the others.
 * PostHog fills none of them on the server's page views.
 */
export function uaParts(ua: string): UaParts {
  const version = ua.search(/\bVersion\/[\d.]/);
  const browser = /\bEdg(?:e|A|iOS)?\//.test(ua)
    ? 'Microsoft Edge'
    : /\b(?:Firefox|FxiOS)\//.test(ua)
      ? 'Firefox'
      : /\b(?:Chrome|CriOS)\//.test(ua)
        ? 'Chrome'
        : version !== -1 && /\bSafari\//.test(ua.slice(version))
          ? /\b(?:iPhone|iPad|iPod)\b/.test(ua)
            ? 'Mobile Safari'
            : 'Safari'
          : null;
  if (/\b(?:iPhone|iPod)\b/.test(ua)) return { browser, os: 'iOS', deviceType: 'Mobile' };
  if (/\biPad\b/.test(ua)) return { browser, os: 'iOS', deviceType: 'Tablet' };
  if (/\bAndroid\b/.test(ua)) {
    return {
      browser,
      os: 'Android',
      deviceType: /\bMobile\b/.test(ua) ? 'Mobile' : 'Tablet',
    };
  }
  if (/\bMacintosh\b|\bMac OS X\b/.test(ua)) {
    return { browser, os: 'Mac OS X', deviceType: 'Desktop' };
  }
  if (/\bWindows\b/.test(ua)) return { browser, os: 'Windows', deviceType: 'Desktop' };
  if (/\bCrOS\b/.test(ua)) return { browser, os: 'Chrome OS', deviceType: 'Desktop' };
  if (/\bLinux\b|\bX11\b/.test(ua))
    return { browser, os: 'Linux', deviceType: 'Desktop' };
  if (/\bMobile\b/.test(ua)) return { browser, os: null, deviceType: 'Mobile' };
  if (/\bTablet\b/.test(ua)) return { browser, os: null, deviceType: 'Tablet' };
  return { browser, os: null, deviceType: null };
}

const BROWSER_WORDS: Record<string, string> = {
  'Microsoft Edge': 'edge',
  Firefox: 'firefox',
  Chrome: 'chrome',
  Safari: 'safari',
  'Mobile Safari': 'safari',
};

/** The device and browser a user agent names: `iphone · safari`, `windows pc · edge`. */
export function uaWords(ua: string): string {
  const { browser, os, deviceType } = uaParts(ua);
  if (!os && !deviceType) return 'unknown device';
  const device = deviceWords({
    os,
    deviceType,
    screenWidth: null,
    screenHeight: null,
    facts: { model: null, gpu: null, touchPoints: null },
  });
  return browser ? `${device} · ${BROWSER_WORDS[browser]}` : device;
}

/**
 * What kind of device, as precisely as the browser lets on: an iPhone by its
 * screen size, a Mac laptop by its screen and chip, a Mac by its chip when the
 * GPU string names it, an Android device by the model its browser reports. A
 * reader whose script was blocked is named from the server's user agent.
 */
export function deviceWords(visitor: DeviceSource): string {
  const { os, deviceType, facts, screenWidth: w, screenHeight: h } = visitor;
  if (visitor.script === 'blocked' && visitor.userAgent)
    return uaWords(visitor.userAgent);
  const size = w && h ? `${Math.min(w, h)}x${Math.max(w, h)}` : '';
  if (os === 'iOS' && deviceType === 'Mobile') return IPHONE_SCREENS[size] ?? 'iphone';
  if (os === 'iOS' && deviceType === 'Tablet') return 'ipad';
  const mac = os === 'Mac OS X' || os === 'macOS';
  // iPadOS Safari reports itself as a Mac; a Mac has no touch screen.
  if (mac && Number(facts.touchPoints) > 1) return 'ipad';
  if (os === 'Android' && (deviceType === 'Mobile' || deviceType === 'Tablet')) {
    const words = deviceType === 'Mobile' ? 'android phone' : 'android tablet';
    return facts.model ? `${words} (${facts.model.toLowerCase()})` : words;
  }
  if (mac) {
    const chip = facts.gpu?.match(APPLE_CHIP)?.[1].toLowerCase();
    const laptop =
      w && h ? MAC_SCREENS[`${Math.max(w, h)}x${Math.min(w, h)}`] : undefined;
    if (laptop) return chip ? `${laptop} (${chip})` : laptop;
    return chip ? `mac (${chip})` : 'mac';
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
 * The system version to show: on a Mac, the one the browser's client hints
 * give (`device_platform_version`), since every Mac browser's user agent
 * says 10.15.7; else PostHog's.
 */
export function osVersionOf(
  visitor: Pick<Visitor, 'os' | 'osVersion'> & { facts: Pick<Facts, 'platformVersion'> }
): string | null {
  const mac = visitor.os === 'Mac OS X' || visitor.os === 'macOS';
  return (mac && visitor.facts.platformVersion) || visitor.osVersion;
}

/** `real address <ip>` when the visit's network came from the address WebRTC saw behind a VPN; else null. */
export function realAddressWords(
  visitor: Pick<Visitor, 'realIp' | 'via'>
): string | null {
  return visitor.realIp && visitor.via ? `real address ${visitor.realIp}` : null;
}

/** Two databases agree on a city when their points are this close, in km: a metro area's span. */
export const PLACE_AGREE_KM = 50;

/**
 * Where a visitor is, as far as it is known: `city` null when it is not.
 * `roughCity` is the city shown as roughly there when `city` holds it back.
 */
export type Place = {
  city: string | null;
  roughCity: string | null;
  region: string | null;
  country: string | null;
  countryCode: string | null;
};

type PlaceSource = Pick<
  Visitor,
  | 'city'
  | 'region'
  | 'regionCode'
  | 'country'
  | 'countryCode'
  | 'lat'
  | 'lon'
  | 'edge'
  | 'network'
> &
  Partial<Pick<Visitor, 'via'>>;

/** One database's word on where an address is. */
type Guess = {
  city: string | null;
  region: string | null;
  regionCode: string | null;
  country: string | null;
  countryCode: string | null;
  lat: number | null;
  lon: number | null;
};

const EARTH_KM = 6371;

/** Great-circle km between two guesses' points; null unless both have one. */
function kmBetween(a: Guess, b: Guess): number | null {
  if (a.lat === null || a.lon === null || b.lat === null || b.lon === null) return null;
  const rad = (deg: number) => (deg * Math.PI) / 180;
  const h =
    Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lon - a.lon) / 2) ** 2;
  return 2 * EARTH_KM * Math.asin(Math.sqrt(h));
}

const same = (a: string | null, b: string | null): boolean =>
  a !== null && b !== null && a.trim().toLowerCase() === b.trim().toLowerCase();

/** Points within PLACE_AGREE_KM; where either has no point, the same name in the same country. */
function sameCity(a: Guess, b: Guess): boolean {
  if (a.city === null || b.city === null) return false;
  const km = kmBetween(a, b);
  return km !== null
    ? km <= PLACE_AGREE_KM
    : same(a.city, b.city) && same(a.countryCode, b.countryCode);
}
/** Both name a code and the codes differ. */
const clash = (a: string | null, b: string | null): boolean =>
  a !== null && b !== null && !same(a, b);
/** One puts the address in another country or state than the other. */
const contradicts = (a: Guess, b: Guess): boolean =>
  clash(a.countryCode, b.countryCode) || clash(a.regionCode, b.regionCode);
const sameCountry = (a: Guess, b: Guess) => same(a.countryCode, b.countryCode);
const sameRegion = (a: Guess, b: Guess) =>
  same(a.regionCode, b.regionCode) && sameCountry(a, b);

/** proxycheck's district in brackets dropped: `Example City (Industrial Layout)` → `Example City`. */
function cityName(city: string | null): string | null {
  const name = city?.trim() ?? '';
  const district = name.endsWith(')') ? name.indexOf('(') : -1;
  return (district === -1 ? name : name.slice(0, district).trim()) || null;
}

/**
 * What each database says, in the order a name is taken from: PostHog's GeoIP,
 * Vercel's edge, proxycheck. Behind a VPN whose real address the visit found
 * (`via`), PostHog's and Vercel's are the VPN's, so only proxycheck's (the
 * real address's) counts. A database that names nothing is left out.
 */
function guessesOf(v: PlaceSource): Guess[] {
  const at = v.network?.place;
  const proxycheck: Guess | null = at
    ? {
        city: cityName(at.city),
        region: at.region,
        regionCode: at.regionCode,
        country: at.country,
        countryCode: at.countryCode,
        lat: at.lat,
        lon: at.lon,
      }
    : null;
  const all: (Guess | null)[] = v.via
    ? [proxycheck]
    : [
        {
          city: v.city,
          region: v.region,
          regionCode: v.regionCode,
          country: v.country,
          countryCode: v.countryCode,
          lat: v.lat,
          lon: v.lon,
        },
        {
          city: v.edge.city,
          region: null,
          regionCode: v.edge.region,
          country: null,
          countryCode: v.edge.country,
          lat: v.edge.lat,
          lon: v.edge.lon,
        },
        proxycheck,
      ];
  return all.filter(
    (g): g is Guess =>
      g !== null &&
      (g.city ?? g.region ?? g.regionCode ?? g.country ?? g.countryCode) !== null
  );
}

/**
 * The place a visitor is shown at, by vote of PostHog's GeoIP, Vercel's edge
 * and proxycheck (each was the odd one out for some readers; proxycheck once
 * put a Delhi reader 1,765 km away):
 * 1. Two put the address in the same city (`sameCity`): the city is known,
 *    though on mobile data only roughly, since there each names the carrier's hub.
 * 2. Only one names a city, and none puts the address in another country or
 *    state: roughly that city.
 * 3. Cities clash: the state two agree on, else the country two agree on.
 * 4. A single database without a city: what it does name.
 */
export function placeOf(visitor: PlaceSource): Place {
  const guesses = guessesOf(visitor);
  const none: Place = {
    city: null,
    roughCity: null,
    region: null,
    country: null,
    countryCode: null,
  };
  const pairs: [Guess, Guess][] = [];
  for (let i = 0; i < guesses.length; i++)
    for (let j = i + 1; j < guesses.length; j++) pairs.push([guesses[i], guesses[j]]);
  // `a`'s country, else `b`'s; a name from `b` only where it fits the code.
  const country = (a: Guess, b?: Guess) => {
    const countryCode = a.countryCode ?? b?.countryCode ?? null;
    const named = b && same(countryCode, b.countryCode) ? b.country : null;
    return { country: a.country ?? named, countryCode };
  };

  const agreed = pairs.find(([a, b]) => sameCity(a, b));
  if (agreed) {
    const [a, b] = agreed;
    const mobile = visitor.network?.kind === 'mobile';
    return {
      city: mobile ? null : a.city,
      roughCity: mobile ? a.city : null,
      region: a.region ?? (contradicts(a, b) ? null : b.region),
      ...country(a, b),
    };
  }
  const cities = guesses.filter((g) => g.city !== null);
  if (cities.length === 1) {
    const [lone] = cities;
    const others = guesses.filter((g) => g !== lone);
    if (!others.some((g) => contradicts(g, lone))) {
      return {
        ...none,
        roughCity: lone.city,
        region: lone.region,
        ...country(
          lone,
          others.find((g) => g.countryCode !== null)
        ),
      };
    }
  }
  const region = pairs.find(([a, b]) => sameRegion(a, b));
  if (region) {
    return {
      ...none,
      region: region[0].region ?? region[1].region,
      ...country(...region),
    };
  }
  const nation = pairs.find(([a, b]) => sameCountry(a, b));
  if (nation) return { ...none, ...country(...nation) };
  if (guesses.length === 1) {
    return { ...none, region: guesses[0].region, ...country(guesses[0]) };
  }
  return none;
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
 * The known city; else `≈ <city>` when the address names a city too rough to
 * trust; else `<region>, city unknown`; with `, <cc>` each way when abroad.
 * Without a region, the country; else `somewhere`.
 */
export function placeWords(visitor: PlaceSource, homeCountry: string | null): string {
  const { city, roughCity, region, country, countryCode } = placeOf(visitor);
  const abroad =
    countryCode && countryCode !== homeCountry ? `, ${countryCode.toLowerCase()}` : '';
  if (city) return `${city.toLowerCase()}${abroad}`;
  if (roughCity) return `≈ ${roughCity.toLowerCase()}${abroad}`;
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
  return dayWords(iso);
}

/** `19 dec`: a PostHog timestamp's wall-clock date, read from its own text. */
export function dayWords(iso: string): string {
  return `${Number(iso.slice(8, 10))} ${MONTHS[Number(iso.slice(5, 7)) - 1]}`;
}

/**
 * Only the script measures reading: a reader whose script was blocked has no
 * depth, so it is in no depth group (it would read as `a glance`).
 */
const inGroup = (v: Visitor, dim: GroupDim): boolean =>
  dim !== 'depth' || v.script !== 'blocked';

const LEFT: Partial<Record<VisitorKind, keyof View['left']>> = {
  you: 'mine',
  automated: 'automated',
  'quick look': 'quick',
};

/**
 * The people a page counts and their groups. Population: current visitors of
 * `kind`, readers when none is asked for, with the owner's own added by
 * `mine`. The group filter narrows `rows` only; `groups` and `networks`
 * describe the whole population.
 */
export function viewOf(
  visitors: readonly Visitor[],
  opts: { mine: boolean; group?: { dim: GroupDim; value: string }; kind?: VisitorKind }
): View {
  const left = { mine: 0, automated: 0, quick: 0, unlabelled: 0 };
  let readers = 0;
  const population: Visitor[] = [];
  for (const v of visitors) {
    if (!v.current) continue;
    if (v.kind === 'reader') readers++;
    const counted = v.kind === null ? 'unlabelled' : LEFT[v.kind];
    if (counted) left[counted]++;
    if (
      v.kind === (opts.kind ?? 'reader') ||
      (opts.mine && opts.kind === undefined && v.kind === 'you')
    ) {
      population.push(v);
    }
  }

  const groups = {} as Record<GroupDim, Group[]>;
  for (const dim of ['loyalty', 'reads', 'depth', 'network'] as const) {
    const people = new Map<string, number>();
    for (const v of population) {
      if (!inGroup(v, dim)) continue;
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
    .filter(
      (v) => !group || (inGroup(v, group.dim) && valueOf(v, group.dim) === group.value)
    )
    .sort((a, b) => Date.parse(b.lastSeen) - Date.parse(a.lastSeen));
  return { rows, total: rows.length, groups, networks, left, readers };
}
