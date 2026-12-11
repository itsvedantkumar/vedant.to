// Header values and host patterns the diary shares between next.config.mjs and
// TypeScript. Plain ESM because next.config.mjs cannot import a .ts module.
import { escapeRegExp } from '../../scripts/regex.mjs';

/**
 * The diary's host outside production. A subdomain of localhost resolves to
 * the loopback in browsers, is a secure context over plain http, and is a
 * valid WebAuthn rpID there (`localhost` itself is not, from a subdomain).
 */
export const DIARY_DEV_HOST = 'diary.localhost';

/** Every diary response: nothing is indexed, followed or archived. */
export const DIARY_ROBOTS = 'noindex, nofollow, noarchive';

/** Nothing on the diary may tell another site that the diary exists. */
export const DIARY_REFERRER = 'no-referrer';

/**
 * Regex source for a Next `has`/`missing` host condition (anchored by Next,
 * port stripped): the production diary host or the dev host.
 * @param {string} host production diary host from site.config.mjs
 * @returns {string}
 */
export function diaryHostPattern(host) {
  return `(?:${escapeRegExp(host)}|${escapeRegExp(DIARY_DEV_HOST)})`;
}
