/**
 * Downloads a photo an agent names by link (add_entry `photos: [{url}]`),
 * without letting the link reach anything but the public internet. Node
 * runtime only.
 *
 * - https only, on the default or an explicit port; no cookies, no auth.
 * - The host is resolved first, and every address it resolves to must be
 *   public: no private, loopback, link-local, CGNAT, multicast, unspecified,
 *   reserved or IPv6 ULA/link-local/mapped address. The connection then goes
 *   to that vetted address (pinnedLookup), so a second DNS answer cannot move
 *   it inside (DNS rebinding). TLS still checks the certificate for the host.
 * - At most PHOTO_REDIRECTS_MAX redirects, each checked the same way.
 * - photoTransport.timeoutMs (15 s) for everything, DNS lookups included;
 *   DIARY_PHOTO_URL_MAX bytes at most, by the declared length and while
 *   streaming.
 * - The body must sniff as an allowed image (lib/diary/photos.ts).
 *
 * The transport (`photoTransport`) is an object so tests can stand in for
 * DNS and HTTP without the network, and shorten the time limit.
 */

import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { readCapped, sniffPhoto } from '@/lib/diary/photos';
import { DIARY_PHOTO_URL_MAX } from '@/lib/validation';

export const PHOTO_REDIRECTS_MAX = 3;

export type Address = { address: string; family: 4 | 6 };

/** One HTTP answer, body not yet read. */
export type PhotoResponse = {
  status: number;
  location: string | null;
  /** The declared Content-Length, or null. */
  length: number | null;
  body: AsyncIterable<Uint8Array>;
  /** Drops the connection without reading the rest. */
  cancel: () => void;
};

// Two lists: node:net's BlockList matches an IPv4 address against IPv6 rules
// through its mapped form, so ::ffff:0:0/96 would block every IPv4 address.
const blockedV4 = new BlockList();
const blockedV6 = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], // "this network", unspecified
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // CGNAT
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, broadcast
] as const) {
  blockedV4.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  ['::', 96], // unspecified, loopback, IPv4-compatible
  ['::ffff:0:0', 96], // IPv4-mapped: refused rather than unwrapped
  ['::ffff:0:0:0', 96], // IPv4-translated
  ['64:ff9b::', 96], // NAT64
  ['64:ff9b:1::', 48],
  ['5f00::', 16], // SRv6 segment identifiers
  ['3fff::', 20], // documentation
  ['100::', 64],
  ['2001::', 23], // Teredo and IETF protocol assignments
  ['2001:db8::', 32],
  ['2002::', 16], // 6to4
  ['fc00::', 7], // ULA
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local
  ['ff00::', 8], // multicast
] as const) {
  blockedV6.addSubnet(net, prefix, 'ipv6');
}

/** Whether `ip` is an address on the public internet. */
export function isPublicAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 0) return false;
  return family === 4 ? !blockedV4.check(ip, 'ipv4') : !blockedV6.check(ip, 'ipv6');
}

/** A `lookup` for node:net that answers every host with the vetted address. */
export function pinnedLookup(vetted: Address): LookupFunction {
  return (_host, options, callback) => {
    if (options.all) callback(null, [vetted]);
    else callback(null, vetted.address, vetted.family);
  };
}

export const photoTransport = {
  /** The whole download's time limit: lookups, redirects and body. */
  timeoutMs: 15_000,

  /** Every address a host resolves to. */
  async resolve(host: string): Promise<Address[]> {
    const found = await lookup(host, { all: true, verbatim: true });
    return found.map(({ address, family }) => ({
      address,
      family: family === 6 ? 6 : 4,
    }));
  },

  /** A GET of `url` over a fresh TLS connection to `address`. */
  get(url: URL, address: Address, signal: AbortSignal): Promise<PhotoResponse> {
    const { promise, resolve, reject } = Promise.withResolvers<PhotoResponse>();
    const req = request(
      url,
      {
        method: 'GET',
        agent: false,
        lookup: pinnedLookup(address),
        headers: { accept: 'image/*', 'user-agent': 'diary-photo-fetch' },
        signal,
      },
      (res) => {
        const declared = Number(res.headers['content-length']);
        resolve({
          status: res.statusCode ?? 0,
          location: res.headers.location ?? null,
          length: Number.isSafeInteger(declared) ? declared : null,
          body: res,
          cancel: () => res.destroy(),
        });
      }
    );
    req.on('error', reject);
    req.end();
    return promise;
  },
};

export type PhotoFetch =
  { ok: true; bytes: Uint8Array<ArrayBuffer> } | { ok: false; reason: string };

const refuse = (reason: string): PhotoFetch => ({ ok: false, reason });

/**
 * The vetted address for an https URL, or why there is none. A lookup is
 * raced against `deadline` (which rejects when `signal` aborts), since
 * dns.lookup itself cannot be cancelled.
 */
async function vet(
  url: URL,
  signal: AbortSignal,
  deadline: Promise<never>
): Promise<Address | string> {
  if (url.protocol !== 'https:') return 'only https links work';
  if (url.username || url.password) return 'a link may not carry a user name or password';
  const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
  let addresses: Address[];
  if (isIP(host)) {
    addresses = [{ address: host, family: isIP(host) === 6 ? 6 : 4 }];
  } else {
    const lookedUp = photoTransport.resolve(host);
    lookedUp.catch(() => {}); // a lookup that loses the race may still fail later
    try {
      addresses = await Promise.race([lookedUp, deadline]);
    } catch (err) {
      if (signal.aborted) throw err;
      return 'the link’s host could not be found';
    }
  }
  if (addresses.length === 0 || !addresses.every((a) => isPublicAddress(a.address))) {
    return 'the link does not point to a public address';
  }
  return addresses[0];
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** Downloads the image at `link`; a refusal says why, in words an agent can relay. */
export async function fetchPhoto(link: string): Promise<PhotoFetch> {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return refuse('only https links work');
  }
  const signal = AbortSignal.timeout(photoTransport.timeoutMs);
  const deadline = Promise.withResolvers<never>();
  signal.addEventListener('abort', () => deadline.reject(signal.reason), { once: true });
  deadline.promise.catch(() => {}); // only ever raced
  try {
    for (let hop = 0; ; hop++) {
      const address = await vet(url, signal, deadline.promise);
      if (typeof address === 'string') return refuse(address);
      const res = await photoTransport.get(url, address, signal);
      if (REDIRECTS.has(res.status) && res.location) {
        res.cancel();
        if (hop === PHOTO_REDIRECTS_MAX) {
          return refuse(`the link redirects more than ${PHOTO_REDIRECTS_MAX} times`);
        }
        url = new URL(res.location, url);
        continue;
      }
      if (res.status !== 200) {
        res.cancel();
        return refuse(`the link answered ${res.status}`);
      }
      if (res.length !== null && res.length > DIARY_PHOTO_URL_MAX) {
        res.cancel();
        return refuse('the photo is larger than 25 MB');
      }
      const bytes = await readCapped(res.body, DIARY_PHOTO_URL_MAX);
      if (!bytes) {
        res.cancel();
        return refuse('the photo is larger than 25 MB');
      }
      if (!sniffPhoto(bytes)) {
        return refuse('the link is not a JPEG, PNG, WebP, GIF or HEIC image');
      }
      return { ok: true, bytes };
    }
  } catch {
    return refuse(
      signal.aborted
        ? `the download took longer than ${photoTransport.timeoutMs / 1000} seconds`
        : 'the link could not be downloaded'
    );
  }
}
