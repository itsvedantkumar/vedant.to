// What each visitor is, decided once at the visit (lib/visitors/kind.mjs): the
// owner first, then a data centre that never clicked, then a visit with no sign
// of reading; and which user agents are not a person reading at all.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NOT_A_READER, didMax, kindOf } from '@/lib/visitors/kind.mjs';
import { seenReportSchema, visitorKindSchema } from '@/lib/validation';

const NETWORKS = [null, 'mobile', 'line', 'vpn', 'data-centre', 'unknown'] as const;
const LEVELS = ['', 's', 'c'] as const;

test('the owner is you, on any network and with any evidence', () => {
  for (const network of NETWORKS)
    for (const did of LEVELS) assert.equal(kindOf({ owner: true, network, did }), 'you');
});

test('a data centre is automated until it clicks; staying is not enough', () => {
  assert.equal(kindOf({ owner: false, network: 'data-centre', did: '' }), 'automated');
  assert.equal(kindOf({ owner: false, network: 'data-centre', did: 's' }), 'automated');
  assert.equal(kindOf({ owner: false, network: 'data-centre', did: 'c' }), 'reader');
});

test('any other network, or none known, is a reader with evidence and a quick look without', () => {
  for (const network of NETWORKS.filter((n) => n !== 'data-centre')) {
    assert.equal(
      kindOf({ owner: false, network, did: '' }),
      'quick look',
      String(network)
    );
    assert.equal(kindOf({ owner: false, network, did: 's' }), 'reader', String(network));
    assert.equal(kindOf({ owner: false, network, did: 'c' }), 'reader', String(network));
  }
});

test('didMax keeps the higher level: a click beats staying beats nothing', () => {
  const rank = { '': 0, s: 1, c: 2 };
  for (const a of LEVELS)
    for (const b of LEVELS) {
      const want = rank[a] >= rank[b] ? a : b;
      assert.equal(didMax(a, b), want, `${a || 'none'} ${b || 'none'}`);
    }
});

test('a report carries at most a level and four short addresses, nothing else', () => {
  assert.deepEqual(seenReportSchema.parse({}), {});
  assert.deepEqual(seenReportSchema.parse({ did: 'c', ips: ['1.2.3.4'] }), {
    did: 'c',
    ips: ['1.2.3.4'],
  });
  for (const bad of [
    { did: '' },
    { did: 'x' },
    { ips: ['1', '2', '3', '4', '5'] },
    { ips: ['1'.repeat(46)] },
    { id: 'someone-else' },
  ])
    assert.equal(seenReportSchema.safeParse(bad).success, false, JSON.stringify(bad));
});

test('?kind= on the visitors list reads quick looks or nothing', () => {
  assert.equal(visitorKindSchema.parse('quick'), 'quick');
  assert.equal(visitorKindSchema.parse('reader'), undefined);
  assert.equal(visitorKindSchema.parse(undefined), undefined);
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
