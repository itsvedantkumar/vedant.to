// The bot rules of lib/visitors/judge.ts: which visitors count as automated and
// why, and the newest Chrome among real clickers that rule 3 compares with.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chromeCeiling,
  judge,
  newestChromeByMonth,
  type Head,
} from '@/lib/visitors/judge';
import { NOT_A_READER } from '@/lib/visitors/kind.mjs';
import type { Network } from '@/lib/visitors/network';

/** A one-view, 8-second Windows Chrome 146 visit: the fleet's shape. */
function head(over: Partial<Head> = {}): Head {
  return {
    clicks: 0,
    views: 1,
    firstSeen: '2026-12-18T10:00:00.000000+05:30',
    lastSeen: '2026-12-18T10:00:08.000000+05:30',
    deviceType: 'Desktop',
    browser: 'Chrome',
    browserVersion: 146,
    zone: 'America/New_York',
    geoZone: 'Europe/London',
    traffic: null,
    script: 'ran',
    userNavigated: null,
    userAgent: null,
    sitePage: true,
    ...over,
  };
}

const LINE: Network = {
  name: 'example broadband',
  kind: 'line',
  asn: 'AS64500',
  org: null,
};
const RELAY: Network = {
  name: 'icloud private relay',
  kind: 'vpn',
  asn: 'AS64501',
  org: null,
};
const HOSTING: Network = {
  name: 'example hosting',
  kind: 'data-centre',
  asn: null,
  org: null,
};

test('a fleet member: one quick view, its clock an ocean away from its address', () => {
  assert.deepEqual(judge(head(), LINE, 159), {
    kind: 'automated',
    why: 'clock does not match address',
  });
});

test('matching clocks, but a Chrome 13 versions behind its clicking contemporaries', () => {
  const fleet = head({ zone: 'Europe/London' });
  const newest = newestChromeByMonth([{ month: '2026-11-01', version: 159 }]);
  assert.equal(newest(fleet.lastSeen), 159);
  assert.deepEqual(judge(fleet, LINE, newest(fleet.lastSeen)), {
    kind: 'automated',
    why: 'outdated browser',
  });
});

test('outdated browser: 7 behind is a person; no clicking contemporary skips the rule', () => {
  const fleet = head({ zone: 'Europe/London', browserVersion: 152 });
  assert.deepEqual(judge(fleet, LINE, 159), { kind: 'person', why: '' });
  assert.deepEqual(judge(head({ zone: 'Europe/London' }), LINE, null), {
    kind: 'person',
    why: '',
  });
});

test('newestChromeByMonth: this month and its two neighbours', () => {
  const newest = newestChromeByMonth([
    { month: '2026-10-01', version: 150 },
    { month: '2026-11-01', version: 156 },
    { month: '2027-01-01', version: 158 },
  ]);
  assert.equal(newest('2026-12-18T10:00:00+05:30'), 158);
  assert.equal(newest('2026-11-01T00:00:00+05:30'), 156);
  assert.equal(newest('2026-09-01T00:00:00+05:30'), 150);
  assert.equal(newest('2026-07-01T00:00:00+05:30'), null);
});

test('a forged Chrome 999 click is ignored; a real Chrome 159 click still counts', () => {
  const quick = (browserVersion: number) =>
    head({ zone: 'Europe/London', browserVersion });
  const forged = newestChromeByMonth([{ month: '2026-12-01', version: 999 }]);
  assert.equal(forged('2026-12-18T10:00:08+05:30'), null);
  assert.deepEqual(judge(quick(158), LINE, forged('2026-12-18T10:00:08+05:30')), {
    kind: 'person',
    why: '',
  });

  const real = newestChromeByMonth([
    { month: '2026-11-01', version: 999 },
    { month: '2026-12-01', version: 159 },
  ]);
  assert.equal(real('2026-12-18T10:00:08+05:30'), 159);
  assert.deepEqual(judge(quick(146), LINE, real('2026-12-18T10:00:08+05:30')), {
    kind: 'automated',
    why: 'outdated browser',
  });
});

test('chromeCeiling: two above the major Chrome is expected to be on at a date', () => {
  assert.equal(chromeCeiling(new Date('2023-12-05T00:00:00Z')), 122);
  assert.equal(chromeCeiling(new Date('2026-12-19T00:00:00Z')), 161);
});

test('a data centre without clicks is automated', () => {
  assert.deepEqual(judge(head({ zone: 'Europe/London' }), HOSTING, null), {
    kind: 'automated',
    why: 'data centre',
  });
});

test('an iCloud relay single view with a mismatched clock is a person', () => {
  assert.deepEqual(judge(head({ browserVersion: 159 }), RELAY, 159), {
    kind: 'person',
    why: '',
  });
});

test('Chrome 152 with clicks is a person, even from a data centre', () => {
  assert.deepEqual(judge(head({ clicks: 2, browserVersion: 152 }), HOSTING, 159), {
    kind: 'person',
    why: '',
  });
});

test('a five-minute single view with a mismatched clock is a person', () => {
  const slow = head({
    browserVersion: 159,
    lastSeen: '2026-12-18T10:05:00.000000+05:30',
  });
  assert.deepEqual(judge(slow, LINE, 159), { kind: 'person', why: '' });
});

test('29 seconds still counts as quick; 30 does not', () => {
  const at = (s: number) =>
    head({ browserVersion: 159, lastSeen: `2026-12-18T10:00:${s}.000000+05:30` });
  assert.equal(judge(at(29), LINE, 159).kind, 'automated');
  assert.equal(judge(at(30), LINE, 159).kind, 'person');
});

test('Asia/Calcutta against Asia/Kolkata is one clock', () => {
  const v = head({ browserVersion: 159, zone: 'Asia/Calcutta', geoZone: 'Asia/Kolkata' });
  assert.deepEqual(judge(v, LINE, 159), { kind: 'person', why: '' });
});

test('an invalid or missing zone skips the clock rule', () => {
  const bad = head({ browserVersion: 159, zone: 'Mars/Olympus_Mons' });
  assert.deepEqual(judge(bad, LINE, 159), { kind: 'person', why: '' });
  assert.deepEqual(judge(head({ browserVersion: 159, geoZone: null }), null, 159), {
    kind: 'person',
    why: '',
  });
});

test('a clock under 3 hours off is a person; an unknown network still gets the rule', () => {
  const near = head({
    browserVersion: 159,
    zone: 'Europe/Berlin',
    geoZone: 'Europe/London',
  });
  assert.equal(judge(near, LINE, 159).kind, 'person');
  assert.equal(
    judge(head({ browserVersion: 159 }), null, 159).why,
    'clock does not match address'
  );
});

test('rule 0: PostHog’s own Automation verdict without clicks', () => {
  const flagged = head({
    zone: 'Europe/London',
    browserVersion: 159,
    traffic: 'Automation',
  });
  assert.deepEqual(judge(flagged, LINE, 159), {
    kind: 'automated',
    why: 'flagged by posthog',
  });
  assert.deepEqual(judge({ ...flagged, clicks: 1 }, LINE, 159), {
    kind: 'person',
    why: '',
  });
});

test('rule 0: a Regular or missing verdict changes nothing', () => {
  const calm = head({ zone: 'Europe/London', browserVersion: 159 });
  assert.deepEqual(judge({ ...calm, traffic: 'Regular' }, LINE, 159), {
    kind: 'person',
    why: '',
  });
  assert.deepEqual(judge({ ...calm, traffic: '' }, LINE, 159), {
    kind: 'person',
    why: '',
  });
  assert.deepEqual(
    judge({ ...head(), traffic: 'Regular' }, LINE, 159).why,
    'clock does not match address'
  );
});

/** A reader whose browser never ran the page script: the server's page views only. */
const blocked = (over: Partial<Head> = {}) =>
  head({
    script: 'blocked',
    views: 1,
    deviceType: null,
    browser: null,
    browserVersion: null,
    zone: null,
    ...over,
  });

test('no script from a data centre is automated', () => {
  assert.deepEqual(judge(blocked({ views: 4, userNavigated: true }), HOSTING, 159), {
    kind: 'automated',
    why: 'no script, data centre',
  });
});

test('no script, one page view the browser did not say a person asked for, is automated', () => {
  assert.deepEqual(judge(blocked({ userNavigated: false }), LINE, 159), {
    kind: 'automated',
    why: 'no script, one request',
  });
});

test('no script and none of its pages a page of the site is automated: a probe for /wp-admin', () => {
  assert.deepEqual(
    judge(blocked({ views: 3, userNavigated: true, sitePage: false }), LINE, 159),
    { kind: 'automated', why: 'no script, unknown pages' }
  );
  // One real page among them is enough to be a reader.
  assert.deepEqual(judge(blocked({ views: 3, userNavigated: true }), LINE, 159), {
    kind: 'person',
    why: '',
  });
  // The site's pages unread this load: the rule does not apply.
  assert.deepEqual(
    judge(blocked({ views: 3, userNavigated: true, sitePage: null }), LINE, 159),
    { kind: 'person', why: '' }
  );
  // A reader whose script ran is judged by what it did, not by the paths.
  assert.deepEqual(judge(head({ clicks: 2, sitePage: false }), LINE, 159), {
    kind: 'person',
    why: '',
  });
});

/** User agents of real browsers, as they send them. */
const BROWSERS = [
  // Chrome on a Mac, Windows and Linux
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
  // Edge
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.3650.66',
  // Safari on a Mac, an iPhone and an iPad
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1',
  'Mozilla/5.0 (iPad; CPU OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1',
  // Chrome and Firefox on an iPhone
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/143.0.7499.92 Mobile/15E148 Safari/604.1',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/146.0 Mobile/15E148 Safari/605.1.15',
  // Firefox on a Mac, Windows and Linux
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:146.0) Gecko/20100101 Firefox/146.0',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:146.0) Gecko/20100101 Firefox/146.0',
  'Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0',
  // Android: Chrome, Samsung Internet, Firefox
  'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (Linux; Android 14; SAMSUNG SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/29.0 Chrome/136.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (Android 15; Mobile; rv:146.0) Gecko/146.0 Firefox/146.0',
  // In-app browsers: Instagram, Facebook, LinkedIn
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/22H20 Instagram 400.0.0.27.81 (iPhone16,2; iOS 18_7; en_US; en; scale=3.00; 1290x2796; 812345678)',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/22H20 [FBAN/FBIOS;FBAV/520.0.0.38.101;FBBV/712345678;FBDV/iPhone16,2;FBMD/iPhone;FBSN/iOS;FBSV/18.7;FBSS/3;FBCR/;FBID/phone;FBLC/en_US;FBOP/5]',
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36 [LinkedInApp]/9.31.1234',
];

/** Scanners and monitors, as they send their user agents. */
const SCANNERS = [
  'Mozilla/5.0 (X11; Linux x86_64; rv:129.0) Gecko/20100101 Firefox/129.0 Observatory/129.0',
  'Mozilla/5.0 (Linux; Android 11; moto g power (2022)) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 Chrome-Lighthouse',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 PageSpeed',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 GTmetrix',
  'Pingdom.com_bot_version_1.4_(http://www.pingdom.com/)',
  'Mozilla/5.0 (compatible; UptimeRobot/2.0; http://www.uptimerobot.com/)',
  'Mozilla/5.0 (compatible; Site Monitor/1.0)',
  'Mozilla/5.0 (compatible; SecurityScanner/1.0)',
];

test('the user agents that are not a person reading: every scanner, never a real browser', () => {
  for (const ua of BROWSERS) assert.equal(NOT_A_READER.test(ua), false, ua);
  for (const ua of SCANNERS) assert.equal(NOT_A_READER.test(ua), true, ua);
});

test('a scanner’s user agent is automated, script or not, clicks or not', () => {
  const observatory = SCANNERS[0];
  for (const visitor of [
    blocked({ userAgent: observatory, views: 3, userNavigated: true }),
    head({ userAgent: observatory, clicks: 1 }),
  ]) {
    assert.deepEqual(judge(visitor, LINE, 159), {
      kind: 'automated',
      why: 'scanner or crawler',
    });
  }
  assert.deepEqual(judge(head({ userAgent: BROWSERS[0], clicks: 1 }), LINE, 159), {
    kind: 'person',
    why: '',
  });
});

test('no script is a person otherwise: a navigation a person made, or more than one view', () => {
  assert.deepEqual(judge(blocked({ userNavigated: true }), LINE, 159), {
    kind: 'person',
    why: '',
  });
  assert.deepEqual(judge(blocked({ views: 2, userNavigated: false }), LINE, 159), {
    kind: 'person',
    why: '',
  });
  // Whether a person asked for it is unknown: not enough to call it automated.
  assert.deepEqual(judge(blocked({ userNavigated: null }), null, 159), {
    kind: 'person',
    why: '',
  });
  // The browser-only rules never apply: there is no clock or version to read.
  assert.deepEqual(
    judge(blocked({ userNavigated: true, traffic: 'Automation' }), RELAY, 159),
    {
      kind: 'person',
      why: '',
    }
  );
});
