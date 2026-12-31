// Which visitor ids are probably one person (`linkVisitors`). Pure. The same
// browser fingerprint (`fp_id`) and either a shared address (as the site or
// WebRTC saw it) or the same home or office line. iPhones and iPads of one
// model share a fingerprint, so there the shared address is required.
// Links chain: if a is b and b is c, a is c. The owner's visitors link only to
// each other, so nothing a stranger's browser sends can pull it into the
// owner's set or the other way round.
// An id a restore replaced (`vid_restored`) stays a visitor of its own: it
// saw one page, so it is a quick look and counts nowhere.

export type LinkWhy = 'fingerprint+address' | 'fingerprint+line';

/** Another id of the same person, and the link that reached it. */
export type SameAs = { id: string; why: LinkWhy };

/** What the rules read of one visitor. */
export type LinkNode = {
  id: string;
  /** The browser fingerprint (`fp_id`); null when the script never sent one. */
  fpId: string | null;
  /** An iPhone or iPad: a shared fingerprint there needs a shared address. */
  apple: boolean;
  /** The owner's own visitor (`visitor_kind` is `you`). */
  owner: boolean;
  /** Every address seen for it, as the site and as WebRTC saw them. */
  addresses: readonly string[];
  /** The network name when its kind is a home or office line, else null. */
  line: string | null;
  /** The calendar days it was seen (`YYYY-MM-DD`). */
  days: readonly string[];
};

/**
 * The most other ids named per id. One person has a handful; without a limit,
 * k ids sent with one fingerprint would make k lists of k.
 */
const SAME_AS_MAX = 50;

/** Per id: the other ids of the same person (the nearest `SAME_AS_MAX`), and the distinct days of the whole set. */
export type Links = Map<string, { sameAs: SameAs[]; days: number }>;

/** Indexes of visitors that all link to each other by one shared address, or one line. */
type Hub = number[];

/** Shared addresses before shared lines: a visitor reached by both is listed by its address. */
const KINDS = [
  ['address', 'fingerprint+address'],
  ['line', 'fingerprint+line'],
] as const;

/**
 * Links every pair the rules allow, then walks each id's linked set
 * breadth-first, shared addresses before shared lines (and in the order of
 * `nodes` within each), so each other id carries the link that reached it.
 * Pairs are never listed: visitors with one fingerprint and owner mark share a
 * hub per address and per home line (never on an iPhone or iPad), and a walk
 * opens each hub once and ends at `SAME_AS_MAX` ids, so its cost does not grow
 * with how many ids are linked.
 */
export function linkVisitors(nodes: readonly LinkNode[]): Links {
  const hubs = new Map<string, Hub>();
  const hubsOf = nodes.map(() => ({ address: [] as Hub[], line: [] as Hub[] }));
  const join = (i: number, kind: 'address' | 'line', value: string) => {
    const key = JSON.stringify([nodes[i].fpId, nodes[i].owner, kind, value]);
    let hub = hubs.get(key);
    if (!hub) {
      hub = [];
      hubs.set(key, hub);
    }
    hub.push(i);
    hubsOf[i][kind].push(hub);
  };
  nodes.forEach((n, i) => {
    if (n.fpId === null) return;
    for (const ip of new Set(n.addresses)) join(i, 'address', ip);
    if (!n.apple && n.line !== null) join(i, 'line', n.line);
  });

  // Union-find over the hubs: one linked set per root, its days counted once.
  const parent = nodes.map((_, i) => i);
  const root = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  for (const hub of hubs.values()) {
    for (const m of hub) parent[root(m)] = root(hub[0]);
  }
  const daysByRoot = new Map<number, Set<string>>();
  nodes.forEach((n, i) => {
    const r = root(i);
    const days = daysByRoot.get(r) ?? new Set<string>();
    for (const day of n.days) days.add(day);
    daysByRoot.set(r, days);
  });

  const links: Links = new Map();
  nodes.forEach((n, i) => {
    const days = daysByRoot.get(root(i))!.size;
    const sameAs: SameAs[] = [];
    const opened = new Set<Hub>();
    const reached = new Set([i]);
    const queue = [i];
    walk: for (let at = 0; at < queue.length; at++) {
      for (const [kind, why] of KINDS) {
        const found: number[] = [];
        const room = SAME_AS_MAX - sameAs.length;
        for (const hub of hubsOf[queue[at]][kind]) {
          if (opened.has(hub)) continue;
          opened.add(hub);
          // A hub is in the order of `nodes`, so its first `room` are the ones to keep.
          let taken = 0;
          for (const m of hub) {
            if (taken === room) break;
            if (reached.has(m)) continue;
            reached.add(m);
            found.push(m);
            taken++;
          }
        }
        found.sort((a, b) => a - b);
        for (const m of found.slice(0, room)) {
          queue.push(m);
          sameAs.push({ id: nodes[m].id, why });
        }
        if (sameAs.length === SAME_AS_MAX) break walk;
      }
    }
    links.set(n.id, { sameAs, days });
  });
  return links;
}
