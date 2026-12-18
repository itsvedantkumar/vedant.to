// Which visitors are automated, and why. Pure: every threshold of the bot rules
// lives here, so a rule change relabels everyone on the next admin page load.
import type { Network } from '@/lib/visitors/network';

export type Verdict = {
  kind: 'person' | 'automated';
  why:
    | ''
    | 'flagged by posthog'
    | 'data centre'
    | 'clock does not match address'
    | 'outdated browser';
};

/** The part of a visitor the rules read. Timestamps are PostHog's own, with an offset. */
export type Head = {
  /** `$autocapture` events, all-time. */
  clicks: number;
  /** `$pageview` events, all-time. */
  views: number;
  firstSeen: string;
  lastSeen: string;
  deviceType: string | null;
  browser: string | null;
  browserVersion: number | null;
  /** The browser's own clock zone (`$timezone`). */
  zone: string | null;
  /** The address's zone (`$geoip_time_zone`). */
  geoZone: string | null;
  /** PostHog's verdict on the latest event (`$virt_traffic_type`). */
  traffic: string | null;
};

const PERSON: Verdict = { kind: 'person', why: '' };
const QUICK_MS = 30_000;
const CLOCK_GAP_MINUTES = 180;
const CHROME_BEHIND = 8;
/** Chrome 120 shipped on this day; a new major follows every four weeks. */
const CHROME_120 = Date.UTC(2023, 11, 5);
const CHROME_CYCLE_MS = 28 * 86_400_000;
const CHROME_AHEAD = 2;

/** Minutes east of UTC for a zone at an instant; null for an invalid zone. */
function offsetMinutes(zone: string, at: Date): number | null {
  try {
    const name = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      timeZoneName: 'longOffset',
    })
      .formatToParts(at)
      .find((part) => part.type === 'timeZoneName')?.value;
    if (name === 'GMT') return 0;
    const m = name?.match(/^GMT([+-])(\d{2}):(\d{2})$/);
    if (!m) return null;
    return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
  } catch {
    return null;
  }
}

function clockMismatch(head: Head): boolean {
  if (!head.zone || !head.geoZone) return false;
  const at = new Date(head.lastSeen);
  if (Number.isNaN(at.getTime())) return false;
  const browser = offsetMinutes(head.zone, at);
  const address = offsetMinutes(head.geoZone, at);
  return (
    browser !== null &&
    address !== null &&
    Math.abs(browser - address) >= CLOCK_GAP_MINUTES
  );
}

function quickSingleView(head: Head): boolean {
  const span = Date.parse(head.lastSeen) - Date.parse(head.firstSeen);
  return head.views === 1 && Number.isFinite(span) && span < QUICK_MS;
}

/**
 * Automated only without a single click; the first matching rule names why.
 * `newestChrome` is the newest believable Chrome major clicked around this
 * visitor's month (`newestChromeByMonth`); null skips the outdated-browser rule.
 */
export function judge(
  head: Head,
  network: Network | null,
  newestChrome: number | null
): Verdict {
  if (head.clicks !== 0) return PERSON;
  if (head.traffic && head.traffic !== 'Regular') {
    return { kind: 'automated', why: 'flagged by posthog' };
  }
  if (network?.kind === 'data-centre') return { kind: 'automated', why: 'data centre' };
  if (!quickSingleView(head)) return PERSON;
  if (network?.kind !== 'vpn' && clockMismatch(head)) {
    return { kind: 'automated', why: 'clock does not match address' };
  }
  if (
    newestChrome !== null &&
    head.deviceType === 'Desktop' &&
    head.browser === 'Chrome' &&
    head.browserVersion !== null &&
    newestChrome - head.browserVersion >= CHROME_BEHIND
  ) {
    return { kind: 'automated', why: 'outdated browser' };
  }
  return PERSON;
}

/** Months since year 0 of a timestamp's own wall-clock date (`2026-12-…` → one number). */
function monthIndex(iso: string): number | null {
  const m = iso.match(/^(\d{4})-(\d{2})/);
  return m ? Number(m[1]) * 12 + Number(m[2]) - 1 : null;
}

/**
 * The highest Chrome major a real browser can report on a day: the major
 * expected from Chrome's four-week cycle, plus two for beta and dev builds.
 * Anything above it is forged.
 */
export function chromeCeiling(at: Date): number {
  return 120 + Math.floor((at.getTime() - CHROME_120) / CHROME_CYCLE_MS) + CHROME_AHEAD;
}

/** One row of `CHROME_SQL`: a month's first day and the newest Chrome clicked in it. */
export type ChromeMonth = { month: string; version: number };

/**
 * The newest Chrome major clicked around a `lastSeen`, as a lookup: its
 * calendar month, the month before and the month after. A month whose newest
 * is above what Chrome could have reached by that month's end is forged and
 * skipped. Null when no believable month is near.
 */
export function newestChromeByMonth(
  months: readonly ChromeMonth[]
): (lastSeen: string) => number | null {
  const newest = new Map<number, number>();
  for (const { month: first, version } of months) {
    const month = monthIndex(first);
    if (month === null) continue;
    const end = new Date(Date.UTC(Math.floor(month / 12), (month % 12) + 1, 0));
    if (version > chromeCeiling(end)) continue;
    newest.set(month, Math.max(newest.get(month) ?? 0, version));
  }
  return (lastSeen) => {
    const month = monthIndex(lastSeen);
    if (month === null) return null;
    const near = [month - 1, month, month + 1].flatMap((m) => newest.get(m) ?? []);
    return near.length > 0 ? Math.max(...near) : null;
  };
}
