// Which visitor ids are one person. Pure.
// - One browser (certain): the script found its stored id after the cookie was
//   lost, and named the id the server had just issued (`vid_restored`). The
//   census folds such a replaced id into the id that survives (`foldRestores`)
//   before anything is counted, so it is never a visitor of its own.
// - Probably one person (`linkVisitors`): the same browser fingerprint
//   (`fp_id`) and either a shared address (as the site or WebRTC saw it) or
//   the same home or office line. iPhones and iPads of one model share a
//   fingerprint, so there the shared address is required.
// Links chain: if a is b and b is c, a is c. The owner's visitors link only to
// each other, so a forged owner mark cannot pull a stranger into the owner's
// set or the other way round.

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
  /** The owner's own visitor ('you' or 'probably you'). */
  mine: boolean;
  /** Every address seen for it, as the site and as WebRTC saw them. */
  addresses: readonly string[];
  /** The network name when its kind is a home or office line, else null. */
  line: string | null;
  /** The calendar days it was seen (`YYYY-MM-DD`). */
  days: readonly string[];
};

/** Per id: the other ids of the same person, nearest first, and the distinct days of the whole set. */
export type Links = Map<string, { sameAs: SameAs[]; days: number }>;

/**
 * Per id a restore replaced, the id it folds into: `restored` pairs are
 * `[restored id, replaced id]`, `ids` the census's ids newest first. Restores
 * chain (a replaced b, b replaced c: both fold into a), and the surviving id
 * is the newest one in the chain never replaced; when each was (restores that
 * replaced each other), the newest. A pair naming an id outside `ids` folds
 * nothing. Ids that fold nothing are absent.
 */
export function foldRestores(
  ids: readonly string[],
  restored: readonly (readonly [string, string])[]
): Map<string, string> {
  const known = new Set(ids);
  const parent = new Map<string, string>();
  const root = (id: string): string => {
    let at = id;
    while (parent.has(at)) at = parent.get(at)!;
    if (at !== id) parent.set(id, at);
    return at;
  };
  const replaced = new Set<string>();
  for (const [kept, gone] of restored) {
    if (kept === gone || !known.has(kept) || !known.has(gone)) continue;
    replaced.add(gone);
    const a = root(kept);
    const b = root(gone);
    if (a !== b) parent.set(a, b);
  }

  const survivor = new Map<string, string>();
  for (const id of ids) {
    const group = root(id);
    const best = survivor.get(group);
    // `ids` is newest first: the first id never replaced wins, else the first.
    if (best === undefined || (replaced.has(best) && !replaced.has(id))) {
      survivor.set(group, id);
    }
  }
  const into = new Map<string, string>();
  for (const id of ids) {
    const kept = survivor.get(root(id))!;
    if (kept !== id) into.set(id, kept);
  }
  return into;
}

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
 * opens each hub once, so k ids on one address cost k per walk, not k².
 */
export function linkVisitors(nodes: readonly LinkNode[]): Links {
  const hubs = new Map<string, Hub>();
  const hubsOf = nodes.map(() => ({ address: [] as Hub[], line: [] as Hub[] }));
  const join = (i: number, kind: 'address' | 'line', value: string) => {
    const key = JSON.stringify([nodes[i].fpId, nodes[i].mine, kind, value]);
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
    for (let at = 0; at < queue.length; at++) {
      for (const [kind, why] of KINDS) {
        const found: number[] = [];
        for (const hub of hubsOf[queue[at]][kind]) {
          if (opened.has(hub)) continue;
          opened.add(hub);
          for (const m of hub) {
            if (reached.has(m)) continue;
            reached.add(m);
            found.push(m);
          }
        }
        found.sort((a, b) => a - b);
        for (const m of found) {
          queue.push(m);
          sameAs.push({ id: nodes[m].id, why });
        }
      }
    }
    links.set(n.id, { sameAs, days });
  });
  return links;
}
