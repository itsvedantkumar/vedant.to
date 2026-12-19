// What a visitor is, decided once at the visit and stored on its PostHog person
// (lib/visitors/stamp.ts); the relabel script (scripts/visitor-labels.mjs)
// recounts it from raw events with the same function. Plain ESM so scripts/ can
// import it.

/** @typedef {'you' | 'automated' | 'reader' | 'quick look'} VisitorKind */
/**
 * What the visitor did: `''` nothing seen, `'s'` stayed 30 s, opened a second
 * page or came back, `'c'` clicked. A click outranks staying.
 * @typedef {'' | 's' | 'c'} Did
 */
/** @typedef {import('./network').NetworkKind} NetworkKind */

/**
 * User agents that are not a person reading: crawlers, previews, scripts,
 * scanners and monitors. Each word is checked against real browsers' user
 * agents in tests/visitor-kind.test.ts. The server sends no page view and takes
 * no report for them.
 */
export const NOT_A_READER =
  /bot|crawl|spider|headless|curl|wget|python|scrapy|httpclient|preview|facebookexternalhit|whatsapp|observatory|lighthouse|pagespeed|gtmetrix|pingdom|uptime|monitor|scan/i;

/** @type {Record<Did, number>} */
const RANK = { '': 0, s: 1, c: 2 };

/**
 * The higher of two levels.
 * @param {Did} a
 * @param {Did} b
 * @returns {Did}
 */
export function didMax(a, b) {
  return RANK[a] >= RANK[b] ? a : b;
}

/**
 * The owner is `you`; a data centre is automated until it clicks; anyone else
 * is a reader once they did something, else a quick look. An unknown network
 * (`null`) is not a data centre.
 * @param {{ owner: boolean; network: NetworkKind | null; did: Did }} visit
 * @returns {VisitorKind}
 */
export function kindOf({ owner, network, did }) {
  if (owner) return 'you';
  if (network === 'data-centre') return did === 'c' ? 'reader' : 'automated';
  return did === '' ? 'quick look' : 'reader';
}
