// Pure helpers for the PostHog client in instrumentation-client.ts. No
// posthog import here so tests can load this without a browser.
import { ADMIN_HOST, DIARY_HOST, SITE_HOST } from '@/lib/constants';
import { DIARY_DEV_HOST } from '@/lib/diary/headers.mjs';

/**
 * Whether the PostHog client starts at all. Never on the diary host: session
 * replay records the DOM, and a diary page is full of private text that
 * input masking does not cover. The diary's CSP
 * (`connect-src 'self'`) and the missing /mx proxy there are the other
 * two locks on the same door. Never on the admin host either: nothing there
 * is public, and its proxy (proxy.ts) has no /mx.
 */
export function shouldInitAnalytics(opts: {
  key: string | undefined;
  deployEnv: string | undefined;
  hostname: string;
}): boolean {
  if (
    opts.hostname === DIARY_HOST ||
    opts.hostname === DIARY_DEV_HOST ||
    opts.hostname === ADMIN_HOST
  ) {
    return false;
  }
  return Boolean(opts.key) && opts.deployEnv === 'production';
}

/**
 * Route prefixes that never reach PostHog: the CMS, the dashboard, its login,
 * APIs, and the anonymous whisper form. Masking inputs is not enough for /whisper; a replay
 * still ties mouse movement, referrer and timing to a message meant to be
 * anonymous, so nothing on that route is captured.
 */
export const UNTRACKED_PREFIXES = [
  '/keystatic',
  '/dashboard',
  '/auth',
  '/api',
  '/whisper',
] as const;

/** True for public pages worth analytics and replay; false for admin paths. */
export function isTrackedPath(pathname: string): boolean {
  return !UNTRACKED_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`)
  );
}

/** True for the address of a page of this site (`hostname`, or the site's own host) that analytics never sees. */
export function isUntrackedUrl(url: unknown, hostname: string): boolean {
  if (typeof url !== 'string' || !/^https?:/i.test(url)) return false;
  try {
    const at = new URL(url);
    return (
      (at.hostname === hostname || at.hostname === SITE_HOST) &&
      !isTrackedPath(at.pathname)
    );
  } catch {
    return false;
  }
}

type Bag = Record<string, unknown>;

/** Takes every mention of an untracked page out of `bag`, and of the objects in it. */
function dropUntracked(bag: Bag, hostname: string): void {
  const before = bag.$prev_pageview_pathname;
  if (typeof before === 'string' && !isTrackedPath(before)) {
    for (const key of Object.keys(bag)) {
      if (key.startsWith('$prev_pageview_')) delete bag[key];
    }
    // On a client-side navigation the title can still be the page's before.
    delete bag.title;
  }
  for (const [key, value] of Object.entries(bag)) {
    if (isUntrackedUrl(key, hostname)) {
      delete bag[key];
    } else if (typeof value === 'string') {
      if (key.endsWith('pathname') && !isTrackedPath(value)) {
        delete bag[key];
      } else if (isUntrackedUrl(value, hostname)) {
        if (key === 'arrival_ref') {
          bag[key] = '$direct';
        } else if (key.endsWith('referrer')) {
          // As the server's page view says it (lib/posthog/capture.ts).
          bag[key] = '$direct';
          bag[key.replace(/referrer$/, 'referring_domain')] = '$direct';
        } else {
          delete bag[key];
        }
      }
    } else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      dropUntracked(value as Bag, hostname);
    }
  }
}

/** The parts of a posthog-js event that name pages. */
type PageEvent = { properties?: Bag; $set?: Bag; $set_once?: Bag };

/**
 * A tracked page's event without what it says of an untracked one: posthog-js
 * adds the page before, the session's and the person's first page, referrers
 * and buffered heatmaps to later events. Changes `event` and returns it.
 */
export function withoutUntracked<T extends PageEvent>(event: T, hostname: string): T {
  for (const bag of [event.properties, event.$set, event.$set_once]) {
    if (bag) dropUntracked(bag, hostname);
  }
  return event;
}

/**
 * Whether the reader's selection touches an element that opted out of capture
 * (`ph-no-capture`: an opened redacted line). PostHog checks a copy only where
 * the selection starts, so one that starts above the line would send its words.
 */
export function selectsUncaptured(
  selection: Pick<Selection, 'rangeCount' | 'getRangeAt'> | null,
  page: Pick<Document, 'querySelectorAll'>
): boolean {
  if (!selection) return false;
  const secrets = [...page.querySelectorAll('.ph-no-capture')];
  return Array.from({ length: selection.rangeCount }, (_, i) =>
    selection.getRangeAt(i)
  ).some((range) => secrets.some((secret) => range.intersectsNode(secret)));
}

/** Pathname of an absolute URL, or null when it does not parse. */
export function pathnameOf(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  try {
    return new URL(url).pathname;
  } catch {
    return null;
  }
}

/**
 * The owner mark: a browser that signed in to admin carries a mark signed by
 * the server (signOwnerMark in lib/auth/session.ts) on the site and every
 * subdomain, until it signs out there. The server labels that browser's
 * visitor `you` at each visit (lib/visitors/stamp.ts). HttpOnly: no script
 * needs it, and none may copy it.
 */
export const OWNER_COOKIE = 'own';

/** Set-Cookie value for the owner mark `token`; 400 days, the most browsers keep. */
export function ownerCookie(token: string): string {
  return `${OWNER_COOKIE}=${token}; Domain=${SITE_HOST}; Path=/; Max-Age=34560000; SameSite=Lax; Secure; HttpOnly`;
}

/** Set-Cookie value that ends the owner mark, in the scope it was set with. */
export function clearOwnerCookie(): string {
  return `${OWNER_COOKIE}=; Domain=${SITE_HOST}; Path=/; Max-Age=0; SameSite=Lax; Secure; HttpOnly`;
}

/** The slice of the posthog-js client the recorder switch needs. */
export type RecordingControl = {
  startSessionRecording(): void;
  stopSessionRecording(): void;
};

/**
 * Point the recorder at the current route. Called at init and on every
 * client-side navigation: the App Router never reloads the page, so a
 * one-time check at load would keep recording through a link into
 * /keystatic, or stay off for good after landing there first.
 */
export function syncSessionRecording(client: RecordingControl, pathname: string): void {
  if (isTrackedPath(pathname)) client.startSessionRecording();
  else client.stopSessionRecording();
}

/** How long after leaving an untracked page its content may still be shown. */
const LEAVE_MS = 1_000;

/**
 * The recorder's switch for client-side navigations, called with the path of
 * each as it starts, when the page left is still on the screen. So on the way
 * out of an untracked page recording waits (`later`) until the address has
 * changed and the next page has had time to replace it.
 */
export function recorderSwitch(
  client: RecordingControl,
  pathname: () => string,
  later: (run: () => void) => unknown = (run) => setTimeout(run, LEAVE_MS)
): (next: string) => void {
  let from = pathname();
  let latest = 0;
  return (next) => {
    const turn = ++latest;
    // The Back button changes the address before the page: `from` still knows.
    const leaving = !isTrackedPath(from) || !isTrackedPath(pathname());
    from = next;
    if (!leaving || !isTrackedPath(next)) {
      syncSessionRecording(client, next);
      return;
    }
    const start = () => {
      if (turn !== latest) return;
      if (isTrackedPath(pathname())) client.startSessionRecording();
      else later(start);
    };
    later(start);
  };
}
