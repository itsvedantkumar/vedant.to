// The consent switch, NEXT_PUBLIC_ANALYTICS_CONSENT: `off` (unset, and any
// value but `eu`) counts every reader as before; `eu` asks readers in the EU,
// the EEA, Britain and Switzerland first. proxy.ts decides by the reader's
// country and sets `consent=ask` for those it must ask, `consent=unasked` for
// those it need not; the page script (instrumentation-client.ts) never knows
// the country and reads that cookie instead (pageConsentState); the banner
// (components/consent-banner.tsx) stores the answer. Imports nothing: the page
// script loads this too.

export const CONSENT_COOKIE = 'consent';

/** Fired on `window` when the reader answers, so the page script can start without a reload. */
export const CONSENT_EVENT = 'consent:answered';

/**
 * `collect`: count the reader; `ask`: nothing until they agree; `declined`:
 * they said no; `unknown`: the page script cannot tell (the proxy never saw
 * this load), so nothing, and no banner either.
 */
export type ConsentState = 'collect' | 'ask' | 'declined' | 'unknown';

/** What the `consent` cookie holds: the reader's answer, or the proxy's own word. */
export type ConsentAnswer = 'ask' | 'unasked' | 'yes' | 'no';

/**
 * Where the GDPR or its British and Swiss counterparts apply: the EU members,
 * their territories with their own country code (Åland, the French overseas
 * departments, Saint-Martin), the rest of the EEA (Iceland, Liechtenstein,
 * Norway), Britain and Switzerland. Keys are ISO 3166-1 alpha-2, as Vercel's
 * `x-vercel-ip-country` sends them.
 */
const ASKED = new Set(
  'AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE AX GF GP MQ RE YT MF IS LI NO GB CH'.split(
    ' '
  )
);

/** How long each is kept: the proxy's `ask` and `unasked` for the session, a yes 400 days, a no 180. */
const KEPT: Record<ConsentAnswer, string> = {
  ask: '',
  unasked: '',
  yes: '; Max-Age=34560000',
  no: '; Max-Age=15552000',
};

/** The reader's stored answer in a Cookie header (or `document.cookie`), when it is one. */
function answerIn(cookieHeader: string): ConsentAnswer | null {
  const prefix = `${CONSENT_COOKIE}=`;
  const raw = cookieHeader
    .split(/;\s*/)
    .find((entry) => entry.startsWith(prefix))
    ?.slice(prefix.length);
  return raw === 'ask' || raw === 'unasked' || raw === 'yes' || raw === 'no' ? raw : null;
}

/**
 * Whether this reader is counted. Under `eu`, a reader who agreed is, one who
 * declined is not, and one who has not answered is asked when the request
 * comes from a country in ASKED, or when an earlier response already asked
 * (the page script passes no country); everyone else is counted.
 */
export function consentState(opts: {
  mode: string | undefined;
  country: string | null;
  cookieHeader: string;
}): ConsentState {
  if (opts.mode !== 'eu') return 'collect';
  const answer = answerIn(opts.cookieHeader);
  if (answer === 'yes') return 'collect';
  if (answer === 'no') return 'declined';
  if (answer === 'ask' || ASKED.has(opts.country?.toUpperCase() ?? '')) return 'ask';
  return 'collect';
}

/**
 * Whether the proxy, counting a reader under `eu`, has yet to say so to the
 * page script, which knows no country: `consent=unasked`, for the session. The
 * proxy itself decides by the country again on every load.
 */
export function needsUnaskedMark(opts: {
  mode: string | undefined;
  cookieHeader: string;
}): boolean {
  return opts.mode === 'eu' && answerIn(opts.cookieHeader) === null;
}

/**
 * Whether the page script counts this reader, from `document.cookie` alone.
 * Under `eu` it counts only on a yes or on the proxy's `unasked`, never on a
 * visitor id: that lasts 400 days, so it may predate the switch, come from
 * another country or outlive a no. A load the proxy never handled (a prerender
 * or prefetch, a landing on an untracked path followed by in-app navigation, a
 * browser that keeps no cookies) left neither, and its reader may be one the
 * proxy would ask: `unknown`.
 */
export function pageConsentState(opts: {
  mode: string | undefined;
  cookieHeader: string;
}): ConsentState {
  if (opts.mode !== 'eu') return 'collect';
  const answer = answerIn(opts.cookieHeader);
  if (answer === 'yes' || answer === 'unasked') return 'collect';
  if (answer === 'no') return 'declined';
  return answer ?? 'unknown';
}

/**
 * Set-Cookie value (or `document.cookie` line) for an answer. Host-only:
 * analytics run on the site host alone. Only local hosts drop Secure, since
 * they are served over http (the same rule as the visitor id).
 */
export function consentCookie(answer: ConsentAnswer, hostname: string): string {
  const secure = hostname === 'localhost' || hostname === '127.0.0.1' ? '' : '; Secure';
  return `${CONSENT_COOKIE}=${answer}; Path=/${KEPT[answer]}; SameSite=Lax${secure}`;
}

/**
 * Runs `run` once the reader is counted: at once when they already are, on
 * the reader's yes when they are asked or unknown, never after a no.
 */
export function whenConsented(
  read: () => ConsentState,
  target: Pick<EventTarget, 'addEventListener' | 'removeEventListener'>,
  run: () => void
): void {
  const state = read();
  if (state === 'collect') return run();
  if (state === 'declined') return;
  const answered = () => {
    const now = read();
    if (now === 'ask' || now === 'unknown') return;
    target.removeEventListener(CONSENT_EVENT, answered);
    if (now === 'collect') run();
  };
  target.addEventListener(CONSENT_EVENT, answered);
}

/** Stores the reader's answer and tells the page script (whenConsented). */
export function answerConsent(
  answer: 'yes' | 'no',
  doc: { cookie: string },
  target: Pick<EventTarget, 'dispatchEvent'>,
  hostname: string
): void {
  doc.cookie = consentCookie(answer, hostname);
  target.dispatchEvent(new Event(CONSENT_EVENT));
}
