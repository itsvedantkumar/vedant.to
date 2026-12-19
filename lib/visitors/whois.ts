// Who owns a visitor's address: the registry record over RDAP (organisation,
// network name, address range, country) and the reverse DNS host name over
// Cloudflare's DNS-over-HTTPS. Public addresses only. An owner both sources
// answered for is cached in Redis for 30 days. Never throws: a source that
// fails reads as nulls and logs one line naming the error, never the address.
import { z } from 'zod';
import { redis } from '@/lib/redis';
import { isPublicAddress } from '@/lib/visitors/network';

export type Owner = {
  org: string | null;
  netName: string | null;
  range: string | null;
  country: string | null;
  hostname: string | null;
};

type Registry = Omit<Owner, 'hostname'>;

const RDAP = 'https://rdap.org/ip/';
const DOH = 'https://cloudflare-dns.com/dns-query';
const TIMEOUT_MS = 3_000;
const CACHE_SECONDS = 30 * 86_400;
const TEXT_MAX = 120;
const PTR = 12;

const cacheKey = (ip: string) => `visitors:whois:${ip}`;

const field = z.string().max(TEXT_MAX).nullable();
const ownerSchema = z.object({
  org: field,
  netName: field,
  range: field,
  country: field,
  hostname: field,
});

/** A registry's or resolver's free text, capped: it reaches the page as text only. */
const capped = z
  .string()
  .transform((s) => s.trim().slice(0, TEXT_MAX) || null)
  .nullish()
  .catch(null);

const rdapSchema = z.object({
  name: capped,
  country: capped,
  startAddress: capped,
  endAddress: capped,
  entities: z
    .array(
      z.object({
        roles: z.array(z.string()).optional().catch(undefined),
        // jCard: ['vcard', [[name, params, type, value], ...]]
        vcardArray: z
          .tuple([z.literal('vcard'), z.array(z.array(z.unknown()))])
          .optional()
          .catch(undefined),
      })
    )
    .optional()
    .catch(undefined),
});
type Entity = NonNullable<z.output<typeof rdapSchema>['entities']>[number];

// Status 0 is an answer, 3 (NXDOMAIN) is "no such record"; anything else failed.
const dohSchema = z.object({
  Status: z.number(),
  Answer: z
    .array(z.object({ type: z.number(), data: z.string() }))
    .optional()
    .catch(undefined),
});

/** A failed lookup carrying a short reason (an HTTP or DNS status), never a URL. */
class LookupError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = reason;
  }
}

function logFailure(source: string, err: unknown): void {
  const reason = err instanceof Error ? err.name : 'error';
  console.error(`analytics: address owner lookup failed (${source} ${reason})`);
}

async function getJson(url: string, accept: string): Promise<unknown> {
  const res = await fetch(url, {
    // rdap.org answers 403 to Node fetch's default user agent.
    headers: { accept, 'user-agent': 'site-dashboard' },
    cache: 'no-store',
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new LookupError(String(res.status));
  return res.json();
}

const fnOf = (entity: Entity | undefined): string | null => {
  const prop = entity?.vcardArray?.[1].find((p) => p[0] === 'fn');
  return capped.parse(prop?.[3]) ?? null;
};

/** The registry record; rdap.org redirects to the registry that holds the address. */
async function registry(ip: string): Promise<Registry> {
  const record = rdapSchema.parse(await getJson(`${RDAP}${ip}`, 'application/rdap+json'));
  const entities = record.entities ?? [];
  // APNIC and RIPE list contacts before the registrant; ARIN lists it first.
  const owner =
    entities.find((e) => e.roles?.includes('registrant') && fnOf(e)) ??
    entities.find((e) => fnOf(e));
  const { startAddress: start, endAddress: end } = record;
  return {
    org: fnOf(owner),
    netName: record.name ?? null,
    range: start && end ? `${start}–${end}`.slice(0, TEXT_MAX) : null,
    country: record.country ?? null,
  };
}

/** The reverse DNS name: dotted octets backwards, or IPv6's 32 nibbles backwards. */
function reverseName(ip: string): string {
  if (!ip.includes(':')) return `${ip.split('.').reverse().join('.')}.in-addr.arpa`;
  let text = ip.toLowerCase();
  // An embedded IPv4 tail (::ffff:192.0.2.1) becomes its two hex groups.
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number);
    text = `${text.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const zeros = tail === undefined ? [] : Array(8 - left.length - right.length).fill('0');
  const hex = [...left, ...zeros, ...right].map((g) => g.padStart(4, '0')).join('');
  return `${[...hex].reverse().join('.')}.ip6.arpa`;
}

async function hostOf(ip: string): Promise<string | null> {
  const query = new URLSearchParams({ name: reverseName(ip), type: 'PTR' });
  const answer = dohSchema.parse(
    await getJson(`${DOH}?${query}`, 'application/dns-json')
  );
  if (answer.Status !== 0 && answer.Status !== 3) {
    throw new LookupError(`status ${answer.Status}`);
  }
  const record = answer.Answer?.find((a) => a.type === PTR);
  return capped.parse(record?.data.replace(/\.$/, '')) ?? null;
}

type Store = {
  mget(...keys: string[]): Promise<unknown[]>;
  set(key: string, value: unknown, opts: { ex: number }): Promise<unknown>;
};

/**
 * Who owns `ip`, each part null when unknown. Private, local and malformed
 * addresses are never looked up. Cached answers come from Redis; without
 * Redis, or when it fails, both sources are asked every time.
 */
export async function lookupOwner(ip: string): Promise<Owner> {
  const none: Owner = {
    org: null,
    netName: null,
    range: null,
    country: null,
    hostname: null,
  };
  if (!isPublicAddress(ip)) return none;
  let store = redis as Store | null;
  if (store) {
    try {
      const [value] = await store.mget(cacheKey(ip));
      const cached = ownerSchema.safeParse(value);
      if (cached.success) return cached.data;
    } catch (err) {
      logFailure('redis', err);
      store = null;
    }
  }

  const [record, host] = await Promise.allSettled([registry(ip), hostOf(ip)]);
  if (record.status === 'rejected') logFailure('rdap', record.reason);
  if (host.status === 'rejected') logFailure('ptr', host.reason);
  const owner: Owner = {
    ...(record.status === 'fulfilled' ? record.value : none),
    hostname: host.status === 'fulfilled' ? host.value : null,
  };
  if (store && record.status === 'fulfilled' && host.status === 'fulfilled') {
    try {
      await store.set(cacheKey(ip), owner, { ex: CACHE_SECONDS });
    } catch (err) {
      logFailure('redis', err);
    }
  }
  return owner;
}
