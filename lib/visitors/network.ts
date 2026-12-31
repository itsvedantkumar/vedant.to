// The network behind a visitor's address, from proxycheck.io's v3 API: its name
// as a person would say it and its kind (mobile data, a home or office line, a
// VPN or relay, a data centre). Answers are cached in Redis for 30 days, an
// IPv6 address's by its /64; misses are capped per load and per UTC day so
// forged addresses cannot burn the free allowance. Never throws: an address it
// cannot name reads as unknown.
import { BlockList, isIP } from 'node:net';
import { z } from 'zod';
import { proxycheckKey } from '@/lib/env';
import { redis } from '@/lib/redis';

export type NetworkKind = 'mobile' | 'line' | 'vpn' | 'data-centre' | 'unknown';
/** Where proxycheck places an address, as it says it (each part at most 60 characters). */
export type NetworkPlace = {
  city: string | null;
  region: string | null;
  /** The state's code as proxycheck gives it, e.g. `DL`. */
  regionCode: string | null;
  country: string | null;
  countryCode: string | null;
  /** The point, both or neither. */
  lat: number | null;
  lon: number | null;
};
export type Network = {
  name: string;
  kind: NetworkKind;
  asn: string | null;
  org: string | null;
  /** Absent when proxycheck gave none. */
  place?: NetworkPlace;
};

const ENDPOINT = 'https://proxycheck.io/v3/';
const TIMEOUT_MS = 4_000;
const CACHE_SECONDS = 30 * 86_400;
const SPENT_SECONDS = 2 * 86_400;
const PER_LOAD = 200;
const PER_DAY = 600;
const PER_REQUEST = 100;
const MGET_CHUNK = 200;
const NAME_MAX = 60;

const NETWORK_KINDS = ['mobile', 'line', 'vpn', 'data-centre', 'unknown'] as const;

// Hex digits, dots and colons only: `isIP` alone accepts a `%zone` suffix
// (`2001:db8::1%2F..`), which would travel into the lookup URL and cache key.
const ADDRESS = /^[0-9a-fA-F:.]+$/;

// Private, shared, documentation, benchmarking, multicast and reserved ranges:
// none is a reader's own address, and a lookup of one only spends the budget.
const PRIVATE = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  PRIVATE.addSubnet(net, bits, 'ipv4');
}
for (const [net, bits] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  PRIVATE.addSubnet(net, bits, 'ipv6');
}

/** A public address that is safe to put in a lookup request and a Redis key. */
export function isPublicAddress(ip: string): boolean {
  const family = ADDRESS.test(ip) ? isIP(ip) : 0;
  if (family === 0) return false;
  return !PRIVATE.check(ip, family === 4 ? 'ipv4' : 'ipv6');
}

/**
 * Who `ip` is: an IPv4 address itself; an IPv6 one by its /64, since a single
 * connection is handed a whole /64 and may send from any address in it. An
 * IPv4-mapped IPv6 address is its IPv4 one.
 */
export function addressHolder(ip: string): string {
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

/**
 * Whose lookup allowance `ip` spends: an IPv4 address its own; an IPv6 one its
 * /48's, the block one customer is commonly given, with 65,536 /64s in it.
 */
export function addressSender(ip: string): string {
  const holder = addressHolder(ip);
  if (!holder.includes(':')) return holder;
  return `${holder.split(':').slice(0, 3).join(':')}::/48`;
}

/**
 * One entry per holder: every address of an IPv6 /64 shares its network.
 * `net2`: answers cached under `visitors:net:` hold no place or no point, so
 * they are not read; they expire by their 30-day TTL.
 */
const cacheKey = (holder: string) => `visitors:net2:${holder}`;

const part = z.string().max(NAME_MAX).nullable();
const cachedSchema = z.object({
  name: z.string().max(NAME_MAX),
  kind: z.enum(NETWORK_KINDS),
  asn: z.string().nullable(),
  org: z.string().nullable(),
  place: z
    .object({
      city: part,
      region: part,
      regionCode: part,
      country: part,
      countryCode: part,
      lat: z.number().nullable(),
      lon: z.number().nullable(),
    })
    .optional()
    .catch(undefined),
});

const text = z.string().nullish().catch(null);
const flag = z.boolean().nullish().catch(null);
/** A provider's free text, capped: it reaches the page as text only. */
const capped = z
  .string()
  .transform((s) => s.trim().slice(0, NAME_MAX) || null)
  .nullish()
  .catch(null);
const entrySchema = z.object({
  network: z.object({ asn: text, provider: text, organisation: text, type: text }),
  detections: z.object({ vpn: flag, proxy: flag, tor: flag, hosting: flag }),
  operator: z.object({ name: z.string() }).nullish(),
  location: z
    .object({
      city_name: capped,
      region_name: capped,
      region_code: capped,
      country_name: capped,
      country_code: capped,
      latitude: z.number().min(-90).max(90).nullish().catch(null),
      longitude: z.number().min(-180).max(180).nullish().catch(null),
    })
    .nullish()
    .catch(null),
});
type Entry = z.output<typeof entrySchema>;

const answerSchema = z.object({ status: z.enum(['ok', 'warning']) });

/** Well-known carriers by a part of their registered name. */
const ALIASES: [string, string][] = [
  ['reliance jio', 'jio'],
  ['bharti airtel', 'airtel'],
  ['vodafone idea', 'vi'],
  ['bharat sanchar', 'bsnl'],
  ['atria convergence', 'act fibernet'],
  ['excitel', 'excitel'],
];

const LEGAL =
  /[\s,]+(?:private|pvt|limited|ltd|inc|llc|corp|corporation|co|company|plc|gmbh)$/;

/** A provider's registered name as a person would say it: `Bharti Airtel Ltd.` → `airtel`. */
export function networkName(raw: string): string {
  let name = raw.toLowerCase().trim();
  const alias = ALIASES.find(([part]) => name.includes(part));
  if (alias) return alias[1];
  for (;;) {
    const next = name.replace(/[\s,.]+$/, '').replace(LEGAL, '');
    if (next === name) break;
    name = next;
  }
  return name.slice(0, NAME_MAX);
}

/** First match wins; the order comes from real answers (an iCloud relay is also `Hosting`). */
function kindOf({ network, detections, operator }: Entry): NetworkKind {
  if (operator) return 'vpn';
  if (network.type === 'Hosting' || detections.hosting) return 'data-centre';
  if (detections.vpn || detections.proxy || detections.tor) return 'vpn';
  if (network.type === 'Wireless') return 'mobile';
  if (network.type === 'Residential' || network.type === 'Business') return 'line';
  return 'unknown';
}

function networkOf(entry: Entry): Network {
  const kind = kindOf(entry);
  let name = networkName(entry.network.provider ?? '');
  if (kind === 'vpn' && entry.operator) {
    const operator = entry.operator.name.toLowerCase().trim();
    name = (operator === 'icloud' ? 'icloud private relay' : operator).slice(0, NAME_MAX);
  }
  const org = entry.network.organisation ? networkName(entry.network.organisation) : '';
  const network: Network = {
    name,
    kind,
    asn: entry.network.asn?.slice(0, NAME_MAX) ?? null,
    org: org && org !== name ? org : null,
  };
  const at = entry.location;
  if (at && (at.city_name || at.region_name || at.country_name || at.country_code)) {
    const { latitude: lat, longitude: lon } = at;
    const point = lat != null && lon != null;
    network.place = {
      city: at.city_name ?? null,
      region: at.region_name ?? null,
      regionCode: at.region_code ?? null,
      country: at.country_name ?? null,
      countryCode: at.country_code ?? null,
      lat: point ? lat : null,
      lon: point ? lon : null,
    };
  }
  return network;
}

const UTC_DAY = () => new Date().toISOString().slice(0, 10);

function logFailure(reason: string): void {
  console.error(`analytics: network lookup failed (${reason})`);
}

const reasonOf = (err: unknown): string => (err instanceof Error ? err.name : 'error');
/** A failed lookup carrying a short reason (a status or the provider's word), never a URL. */
class LookupError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(reason);
    this.name = 'LookupError';
    this.reason = reason;
  }
}

/** Asks proxycheck about up to 100 addresses; resolves the networks it named. Throws on failure. */
async function ask(ips: string[]): Promise<Map<string, Network>> {
  const key = proxycheckKey();
  // The addresses go in the POST field `ips`: the API answers 400 to a GET
  // path of more than about 30. The `?` stays even without a key: a keyless
  // POST to the bare path does not answer with the batch.
  const query = key ? `?key=${encodeURIComponent(key)}` : '?';
  const res = await fetch(`${ENDPOINT}${query}`, {
    method: 'POST',
    body: new URLSearchParams({ ips: ips.join(',') }),
    cache: 'no-store',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new LookupError(String(res.status));
  const body: unknown = await res.json().catch(() => null);
  const answer = answerSchema.safeParse(body);
  if (!answer.success) {
    const status = (body as { status?: unknown } | null)?.status;
    throw new LookupError(
      typeof status === 'string' ? status.slice(0, 20) : 'bad answer'
    );
  }
  const found = new Map<string, Network>();
  const entries = body as Record<string, unknown>;
  for (const ip of ips) {
    const parsed = entrySchema.safeParse(entries[ip]);
    if (parsed.success) found.set(ip, networkOf(parsed.data));
  }
  return found;
}

type Store = {
  mget(...keys: string[]): Promise<unknown[]>;
  set(key: string, value: unknown, opts: { ex: number }): Promise<unknown>;
  incrby(key: string, n: number): Promise<number>;
  expire(key: string, seconds: number): Promise<unknown>;
};

/**
 * Networks of the public addresses among `ips`, keyed by address. Cached ones
 * come from Redis; up to 200 misses per call (and 600 per UTC day across
 * loads) are asked of proxycheck, one address per holder. `allow`, when given,
 * is asked only when some are not cached, with how many would be asked; false
 * asks none, and what it throws is thrown. Any other failure logs and returns
 * what is known.
 */
export async function lookupNetworks(
  ips: string[],
  opts: { allow?: (misses: number) => Promise<boolean> } = {}
): Promise<Map<string, Network>> {
  const found = new Map<string, Network>();
  // Each public address's holder; the first address of a holder stands for it.
  const holderOf = new Map<string, string>();
  const holders = new Map<string, string>();
  for (const ip of ips) {
    if (holderOf.has(ip) || !isPublicAddress(ip)) continue;
    const holder = addressHolder(ip);
    holderOf.set(ip, holder);
    if (!holders.has(holder)) holders.set(holder, ip);
  }
  if (holders.size === 0) return found;
  const byHolder = new Map<string, Network>();
  const resolved = () => {
    for (const [ip, holder] of holderOf) {
      const network = byHolder.get(holder);
      if (network) found.set(ip, network);
    }
    return found;
  };
  const store = redis as Store | null;

  const wanted = [...holders.keys()];
  if (store) {
    try {
      for (let i = 0; i < wanted.length; i += MGET_CHUNK) {
        const chunk = wanted.slice(i, i + MGET_CHUNK);
        const values = await store.mget(...chunk.map(cacheKey));
        chunk.forEach((holder, j) => {
          const cached = cachedSchema.safeParse(values[j]);
          if (cached.success) byHolder.set(holder, cached.data);
        });
      }
    } catch (err) {
      logFailure(`redis ${reasonOf(err)}`);
      return resolved();
    }
  }
  let misses = [...holders]
    .filter(([holder]) => !byHolder.has(holder))
    .slice(0, PER_LOAD);
  if (misses.length === 0) return resolved();
  if (opts.allow && !(await opts.allow(misses.length))) return resolved();
  if (store) {
    try {
      const spentKey = `visitors:net:spent:${UTC_DAY()}`;
      const spent = await store.incrby(spentKey, misses.length);
      await store.expire(spentKey, SPENT_SECONDS);
      const fits = Math.max(0, PER_DAY - (spent - misses.length));
      misses = misses.slice(0, fits);
    } catch (err) {
      logFailure(`redis ${reasonOf(err)}`);
      return resolved();
    }
  }

  try {
    for (let i = 0; i < misses.length; i += PER_REQUEST) {
      const batch = misses.slice(i, i + PER_REQUEST);
      const asked = await ask(batch.map(([, ip]) => ip));
      const named = batch.flatMap(([holder, ip]) => {
        const network = asked.get(ip);
        return network ? [[holder, network] as const] : [];
      });
      for (const [holder, network] of named) byHolder.set(holder, network);
      if (store) {
        await Promise.all(
          named.map(([holder, network]) =>
            store.set(cacheKey(holder), network, { ex: CACHE_SECONDS })
          )
        );
      }
    }
  } catch (err) {
    logFailure(err instanceof LookupError ? err.reason : reasonOf(err));
  }
  return resolved();
}
