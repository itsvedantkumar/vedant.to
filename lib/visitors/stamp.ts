// The labels the server writes on a visitor's PostHog person at each visit
// (docs/visitors.md): what kind of visitor it is, decided here once with
// kindOf, and the network it is really on. Sent with the server's page view of
// a browser that runs no page script (lib/posthog/capture.ts), and with each
// report of one that does (app/api/seen/route.ts). The dashboard only reads
// them. Never throws: a slow or broken Redis or lookup costs the network
// labels, never the visit.
import { verifyOwnerMark } from '@/lib/auth/session';
import { authEnv } from '@/lib/env';
import { redis } from '@/lib/redis';
import { getTrustedIP } from '@/lib/request';
import { kindOf, type Did, type VisitorKind } from '@/lib/visitors/kind.mjs';
import {
  addressHolder,
  addressSender,
  isPublicAddress,
  lookupNetworks,
  type Network,
} from '@/lib/visitors/network';
import { ownerAddresses, recordOwnerAddress } from '@/lib/visitors/owner';

/** Headers as a request carries them. */
export type HeaderSource = { get(name: string): string | null };

export type Stamp = {
  kind: VisitorKind;
  owner: boolean;
  /** Person properties to `$set`. */
  set: Record<string, string | boolean>;
  /** Person properties to `$unset`: what the network now known does not have. */
  unset: string[];
};

/** The longest the network labels may hold a visit's write. */
export const LABEL_WAIT_MS = 5_000;

/**
 * The most uncached addresses of one sender (`addressSender`) looked up per UTC
 * day, so that no one spends the allowance every visitor shares.
 */
const OWN_PER_SENDER = 20;

/**
 * Claimed (WebRTC) addresses taken per report; of those not cached, the most
 * looked up per UTC day in all, and per sender.
 */
const REAL_PER_REPORT = 2;
const REAL_PER_DAY = 100;
const REAL_PER_SENDER = 6;
const COUNT_SECONDS = 2 * 86_400;

/** Networks that hide the reader's own. */
const HIDING: Partial<Record<Network['kind'], true>> = { vpn: true, 'data-centre': true };

/** The network's place, by the property each part becomes. */
const PLACE_KEYS = [
  ['net_city', 'city'],
  ['net_region', 'region'],
  ['net_country', 'country'],
  ['net_cc', 'countryCode'],
  ['net_rc', 'regionCode'],
  ['net_lat', 'lat'],
  ['net_lon', 'lon'],
] as const;

/** The via labels: written only when a real address replaced a hiding network. */
const VIA_KEYS = ['via_name', 'via_kind', 'real_ip'];

/**
 * The reader's address as the platform saw it (`x-vercel-forwarded-for`, its
 * first entry), or null without one. A client can write `x-forwarded-for`, so
 * that is never read.
 */
export function readerIp(headers: HeaderSource): string | null {
  const ip = getTrustedIP({ headers }).split(',')[0].trim();
  return ip === 'unknown' ? null : ip;
}

type Found = {
  /** The network of the platform's address. */
  net: Network | null;
  /** The network behind it, from a claimed address, when that was a hiding one. */
  real: { ip: string; network: Network } | null;
  wifi: boolean;
};

type CountStore = {
  incrby(key: string, n: number): Promise<number>;
  expire(key: string, seconds: number): Promise<unknown>;
};

/** Adds `n` to a day's count; true while it stays within `limit`. */
async function counted(
  store: CountStore,
  key: string,
  n: number,
  limit: number
): Promise<boolean> {
  const total = await store.incrby(key, n);
  if (total === n) await store.expire(key, COUNT_SECONDS);
  return total <= limit;
}

/**
 * Whether the platform's address `ip`, not cached, may be looked up: within
 * its sender's 20 a day. True without Redis, where nothing is counted.
 */
async function ownAllowed(ip: string, n: number): Promise<boolean> {
  const store = redis as CountStore | null;
  if (!store) return true;
  const day = new Date().toISOString().slice(0, 10);
  return counted(store, `visitors:net:by:${addressSender(ip)}:${day}`, n, OWN_PER_SENDER);
}

/**
 * Whether `n` uncached claimed addresses of a report from `ip` may be looked
 * up: within the sender's 6 a day, then the day's 100. False without Redis.
 */
async function realAllowed(ip: string, n: number): Promise<boolean> {
  const store = redis as CountStore | null;
  if (!store) return false;
  const day = new Date().toISOString().slice(0, 10);
  return (
    (await counted(
      store,
      `visitors:net:real-by:${addressSender(ip)}:${day}`,
      n,
      REAL_PER_SENDER
    )) && (await counted(store, `visitors:net:real:${day}`, n, REAL_PER_DAY))
  );
}

async function networksOf(
  headers: HeaderSource,
  ip: string,
  owner: boolean,
  realIps: readonly string[],
  onClaims: (() => void) | undefined
): Promise<Found> {
  const [networks] = await Promise.all([
    lookupNetworks([ip], { allow: (n) => ownAllowed(ip, n) }),
    owner ? recordOwnerAddress({ headers }) : undefined,
  ]);
  const net = networks.get(ip) ?? null;
  let real: Found['real'] = null;
  if (net && HIDING[net.kind]) {
    // Not the sender's own address, nor another in its /64: that is the same network.
    const own = addressHolder(ip);
    const claimed = [
      ...new Set(realIps.filter((a) => isPublicAddress(a) && addressHolder(a) !== own)),
    ].slice(0, REAL_PER_REPORT);
    if (claimed.length > 0) {
      onClaims?.();
      const found = await lookupNetworks(claimed, {
        allow: (n) => realAllowed(ip, n),
      });
      for (const address of claimed) {
        const network = found.get(address);
        if (network && !HIDING[network.kind] && network.kind !== 'unknown') {
          real = { ip: address, network };
          break;
        }
      }
    }
  }
  // `your wifi` needs a home or office line: nobody else costs a read.
  const wifi = !owner && net?.kind === 'line' && (await ownerAddresses([ip])).has(ip);
  return { net, real, wifi };
}

/**
 * The labels for one visit: the owner when `ownerMark` is a mark this server
 * signed; the network of the platform's address, or, when that is a VPN or a
 * data centre, of the first of `realIps` (the WebRTC addresses the page script
 * found) that is neither; `your wifi` for another browser on an address the
 * owner used this week, on a home or office line; the kind from those and
 * what the visitor did (`did`). `onClaims` is called just before any of
 * `realIps` is looked up: from then on, how long this takes tells whether that
 * address is cached, so its caller must not let the sender see it.
 */
export async function stampOf(input: {
  headers: HeaderSource;
  ownerMark: string | undefined;
  did: Did;
  realIps: readonly string[];
  onClaims?: () => void;
}): Promise<Stamp> {
  const trusted = readerIp(input.headers);
  const ip = trusted !== null && isPublicAddress(trusted) ? trusted : null;
  const owner = await verifyOwnerMark(
    input.ownerMark,
    authEnv().KEYSTATIC_SESSION_SECRET
  );

  let found: Found = { net: null, real: null, wifi: false };
  if (ip) {
    const timeout = Promise.withResolvers<'timeout'>();
    const timer = setTimeout(() => timeout.resolve('timeout'), LABEL_WAIT_MS);
    try {
      const done = await Promise.race([
        networksOf(input.headers, ip, owner, input.realIps, input.onClaims),
        timeout.promise,
      ]);
      if (done === 'timeout')
        console.error('analytics: visitor not labelled in full (timeout)');
      else found = done;
    } catch (err) {
      // The error's name only: a message may carry the address.
      console.error(
        `analytics: visitor not labelled in full (${err instanceof Error ? err.name : 'error'})`
      );
    } finally {
      clearTimeout(timer);
    }
  }

  const { net, real } = found;
  const shown = real?.network ?? net;
  const kind = kindOf({ owner, network: shown?.kind ?? null, did: input.did });
  const set: Stamp['set'] = { visitor_kind: kind, your_wifi: found.wifi };
  const unset: string[] = [];
  if (ip) set.net_ip = ip;
  if (net && shown) {
    set.net_name = shown.name;
    set.net_kind = shown.kind;
    set.net_asn = shown.asn ?? '';
    if (shown.org) set.net_org = shown.org;
    else unset.push('net_org');
    for (const [key, part] of PLACE_KEYS) {
      const value = shown.place?.[part];
      // A latitude of 0 is a value.
      if (value === null || value === undefined || value === '') unset.push(key);
      else set[key] = String(value);
    }
    if (real) {
      set.via_name = net.name;
      set.via_kind = net.kind;
      set.real_ip = real.ip;
    } else {
      unset.push(...VIA_KEYS);
    }
  }
  return { kind, owner, set, unset };
}
