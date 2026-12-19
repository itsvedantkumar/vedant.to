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

/** Strongest first: a visitor reached by a shared address is listed as such. */
const STRENGTH: Record<LinkWhy, number> = {
  'fingerprint+address': 0,
  'fingerprint+line': 1,
};

function probable(a: LinkNode, b: LinkNode): LinkWhy | null {
  if (a.mine !== b.mine) return null;
  const seen = new Set(a.addresses);
  if (b.addresses.some((ip) => seen.has(ip))) return 'fingerprint+address';
  if (a.apple || b.apple) return null;
  return a.line !== null && a.line === b.line ? 'fingerprint+line' : null;
}

/**
 * Links every pair the rules allow, then walks each id's linked set
 * breadth-first, shared addresses before shared lines, so each other id
 * carries the link that reached it.
 */
export function linkVisitors(nodes: readonly LinkNode[]): Links {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const edges = new Map<string, Map<string, LinkWhy>>();
  const link = (a: string, b: string, why: LinkWhy) => {
    if (a === b) return;
    for (const [from, to] of [
      [a, b],
      [b, a],
    ]) {
      const out = edges.get(from) ?? new Map<string, LinkWhy>();
      const had = out.get(to);
      if (had === undefined || STRENGTH[why] < STRENGTH[had]) out.set(to, why);
      edges.set(from, out);
    }
  };

  const byFingerprint = new Map<string, LinkNode[]>();
  for (const n of nodes) {
    if (n.fpId === null) continue;
    const group = byFingerprint.get(n.fpId) ?? [];
    group.push(n);
    byFingerprint.set(n.fpId, group);
  }
  for (const group of byFingerprint.values()) {
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const why = probable(group[i], group[j]);
        if (why) link(group[i].id, group[j].id, why);
      }
    }
  }

  const links: Links = new Map();
  for (const n of nodes) {
    const sameAs: SameAs[] = [];
    const days = new Set(n.days);
    const reached = new Set([n.id]);
    const queue = [n.id];
    for (let at = 0; at < queue.length; at++) {
      const next = [...(edges.get(queue[at]) ?? [])].sort(
        (a, b) => STRENGTH[a[1]] - STRENGTH[b[1]]
      );
      for (const [id, why] of next) {
        if (reached.has(id)) continue;
        reached.add(id);
        queue.push(id);
        sameAs.push({ id, why });
        for (const day of byId.get(id)!.days) days.add(day);
      }
    }
    links.set(n.id, { sameAs, days: days.size });
  }
  return links;
}
