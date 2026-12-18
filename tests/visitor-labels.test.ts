// lib/visitors/labels.ts: the groups a visitor falls in (loyalty, reads, depth),
// the tag on a row, the words the screens print, and viewOf, which picks the
// people a page counts and groups them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Visitor } from '@/lib/visitors/census';
import {
  depthOf,
  deviceWords,
  groupLabel,
  homeCountryOf,
  loyaltyOf,
  networkKindWords,
  placeOf,
  placeWords,
  readsOf,
  sectionOf,
  sourceOf,
  sourceSiteOf,
  tagOf,
  viewOf,
  visitorName,
  whenWords,
} from '@/lib/visitors/labels';

function visitor(over: Partial<Visitor> = {}): Visitor {
  return {
    id: 'v',
    firstSeen: '2026-12-01T10:00:00.000000+05:30',
    lastSeen: '2026-12-18T10:00:00.000000+05:30',
    current: true,
    sessions: 1,
    days: 1,
    views: 2,
    clicks: 1,
    ip: '203.0.113.9',
    city: 'Example City',
    region: null,
    placeRadiusKm: 20,
    countryCode: 'IN',
    country: 'India',
    geoZone: 'Asia/Kolkata',
    zone: 'Asia/Kolkata',
    deviceType: 'Mobile',
    device: 'iPhone',
    os: 'iOS',
    osVersion: '18.1',
    browser: 'Mobile Safari',
    browserVersion: 18,
    language: 'en-IN',
    screenWidth: 390,
    screenHeight: 844,
    webviewApp: null,
    traffic: 'Regular',
    botName: null,
    paths: ['/'],
    shared: [],
    stored: {
      owner: false,
      kind: null,
      why: null,
      mine: null,
      loyalty: null,
      reads: null,
      depth: null,
      source: null,
      netName: null,
      netKind: null,
      netAsn: null,
      netOrg: null,
    },
    network: { name: 'jio', kind: 'mobile', asn: 'AS64500', org: null },
    verdict: { kind: 'person', why: '' },
    mine: null,
    reading: [],
    source: 'direct or apps',
    sourceSite: 'direct',
    seconds: 40,
    loyalty: 'first-time',
    reads: 'home',
    depth: 'part',
    facts: {
      model: null,
      platformVersion: null,
      arch: null,
      gpu: null,
      memoryGb: null,
      cores: null,
      languages: null,
      connection: null,
      touchPoints: null,
      pixelRatio: null,
    },
    ...over,
  };
}

test('loyalty by distinct days', () => {
  assert.equal(loyaltyOf(1), 'first-time');
  assert.equal(loyaltyOf(2), 'came-back');
  assert.equal(loyaltyOf(3), 'regular');
  assert.equal(loyaltyOf(40), 'regular');
});

test('section of a path', () => {
  assert.equal(sectionOf('/'), 'home');
  assert.equal(sectionOf('/blog/some-post'), 'blog');
  assert.equal(sectionOf('/Daily/8-july'), 'daily');
  assert.equal(sectionOf("/it's"), 'other');
  assert.equal(sectionOf(`/${'a'.repeat(41)}`), 'other');
});

test('reads: the section with most seconds wins', () => {
  const reading = [
    { path: '/blog/a', seconds: 100, depth: 1 },
    { path: '/daily/x', seconds: 50, depth: 0.5 },
    { path: '/daily/y', seconds: 60, depth: 0.5 },
    { path: '/', seconds: 500, depth: 1 },
  ];
  assert.equal(readsOf(reading, ['/', '/blog/a']), 'daily');
});

test('reads: without seconds, the first section among viewed pages; else home', () => {
  const idle = [{ path: '/', seconds: 90, depth: 1 }];
  assert.equal(readsOf(idle, ['/', '/quotes', '/blog/x']), 'blog');
  assert.equal(readsOf([], ['/']), 'home');
  assert.equal(readsOf([], []), 'home');
});

test('depth: to the end at 90% for 30 seconds, on a page other than home', () => {
  const page = (depth: number, seconds: number, path = '/blog/a') => [
    { path, seconds, depth },
  ];
  assert.equal(depthOf(page(0.9, 30)), 'end');
  assert.equal(depthOf(page(0.89, 30)), 'part');
  assert.equal(depthOf(page(0.9, 29)), 'part');
  assert.equal(depthOf(page(1, 300, '/')), 'part');
  assert.equal(depthOf(page(0.5, 14)), 'glance');
  assert.equal(depthOf(page(0.5, 15)), 'part');
  assert.equal(depthOf([]), 'glance');
});

test('tag order: you, probably you, regular, came back, none', () => {
  assert.equal(tagOf(visitor({ mine: 'you', loyalty: 'regular' })), 'you');
  assert.equal(
    tagOf(visitor({ mine: 'probably you', loyalty: 'regular' })),
    'probably you'
  );
  assert.equal(tagOf(visitor({ loyalty: 'regular' })), 'regular');
  assert.equal(tagOf(visitor({ loyalty: 'came-back' })), 'came back');
  assert.equal(tagOf(visitor()), null);
});

test('source words: channels in plain words, sites as said', () => {
  assert.equal(sourceOf('Organic Search'), 'search');
  assert.equal(sourceOf('Paid Unknown'), 'other');
  assert.equal(sourceOf(null), 'other');
  assert.equal(sourceSiteOf('$direct'), 'direct');
  assert.equal(sourceSiteOf(null), 'direct');
  assert.equal(sourceSiteOf('www.example.com'), 'example.com');
});

test('device words', () => {
  const d = (device: string | null, os: string | null, deviceType: string | null) =>
    deviceWords(
      visitor({ device, os, deviceType, screenWidth: null, screenHeight: null })
    );
  assert.equal(d('iPhone', 'iOS', 'Mobile'), 'iphone');
  assert.equal(d('iPad', 'iOS', 'Tablet'), 'ipad');
  assert.equal(d(null, 'Android', 'Mobile'), 'android phone');
  assert.equal(d(null, 'Android', 'Tablet'), 'android tablet');
  assert.equal(d(null, 'Mac OS X', 'Desktop'), 'mac');
  assert.equal(d(null, 'Windows', 'Desktop'), 'windows pc');
  assert.equal(d(null, 'Linux', 'Desktop'), 'linux pc');
  assert.equal(d(null, 'Chrome OS', 'Desktop'), 'chromebook');
  assert.equal(d(null, 'Plan 9', 'Mobile'), 'phone');
  assert.equal(d(null, null, 'Tablet'), 'tablet');
  assert.equal(d(null, null, 'Desktop'), 'computer');
  assert.equal(d(null, null, null), 'unknown device');
});

/** A visitor with the stored device facts `facts` laid over none. */
const withFacts = (over: Partial<Visitor>, facts: Partial<Visitor['facts']>) => {
  const v = visitor(over);
  return { ...v, facts: { ...v.facts, ...facts } };
};

test('device words: an iPhone is named by its screen size, either way up', () => {
  const phone = (screenWidth: number | null, screenHeight: number | null) =>
    deviceWords(visitor({ screenWidth, screenHeight }));
  assert.equal(phone(402, 874), 'iphone 16 pro / 17 / 17 pro');
  assert.equal(phone(874, 402), 'iphone 16 pro / 17 / 17 pro');
  assert.equal(phone(440, 956), 'iphone 16 pro max / 17 pro max');
  assert.equal(phone(420, 912), 'iphone air');
  assert.equal(phone(393, 852), 'iphone 14 pro / 15 / 15 pro / 16');
  assert.equal(phone(430, 932), 'iphone 14 pro max / 15 plus / 15 pro max / 16 plus');
  assert.equal(phone(390, 844), 'iphone 12 / 12 pro / 13 / 13 pro / 14 / 16e');
  assert.equal(phone(428, 926), 'iphone 12 pro max / 13 pro max / 14 plus');
  assert.equal(phone(375, 812), 'iphone x / xs / 11 pro / 12 mini / 13 mini');
  assert.equal(phone(414, 896), 'iphone xr / xs max / 11 / 11 pro max');
  assert.equal(phone(375, 667), 'iphone se / 6s / 7 / 8');
  assert.equal(phone(414, 736), 'iphone 6s plus / 7 plus / 8 plus');
  assert.equal(phone(320, 568), 'iphone se (1st) / 5s');
  // A size no iPhone has, or none at all: just an iPhone.
  assert.equal(phone(400, 800), 'iphone');
  assert.equal(phone(null, null), 'iphone');
});

test('device words: an iPad on iPadOS Safari reports a Mac, but has touch points', () => {
  const mac = { device: null, os: 'Mac OS X', deviceType: 'Desktop' };
  assert.equal(deviceWords(withFacts(mac, { touchPoints: '5' })), 'ipad');
  assert.equal(deviceWords(withFacts(mac, { touchPoints: '1' })), 'mac');
  assert.equal(deviceWords(withFacts(mac, { touchPoints: null })), 'mac');
});

test('device words: a Mac is named by its chip when the GPU string gives it', () => {
  const mac = { device: null, os: 'Mac OS X', deviceType: 'Desktop' };
  const gpu = (g: string | null) => deviceWords(withFacts(mac, { gpu: g }));
  assert.equal(
    gpu('ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Pro, Unspecified Version)'),
    'mac (m3 pro)'
  );
  assert.equal(gpu('Apple M2'), 'mac (m2)');
  assert.equal(gpu('Apple M4 Max'), 'mac (m4 max)');
  // Safari hides the chip behind a generic name.
  assert.equal(gpu('Apple GPU'), 'mac');
  assert.equal(gpu(null), 'mac');
});

test('device words: an Android device is named by the model its browser reports', () => {
  const android = (deviceType: string, model: string | null) =>
    deviceWords(withFacts({ device: null, os: 'Android', deviceType }, { model }));
  assert.equal(android('Mobile', 'Pixel 9'), 'android phone (pixel 9)');
  assert.equal(android('Tablet', 'SM-X710'), 'android tablet (sm-x710)');
  assert.equal(android('Mobile', null), 'android phone');
  assert.equal(android('Mobile', ''), 'android phone');
});

/** A home line proxycheck gave no place for: PostHog's GeoIP decides. */
const LINE_NET = {
  name: 'example broadband',
  kind: 'line' as const,
  asn: null,
  org: null,
};
const onLine = (over: Partial<Visitor>) => visitor({ network: LINE_NET, ...over });

test('place: PostHog’s city counts only within 50 km, and never on mobile data', () => {
  assert.equal(placeOf(onLine({ placeRadiusKm: 20 })).city, 'Example City');
  assert.equal(placeOf(onLine({ placeRadiusKm: 50 })).city, 'Example City');
  assert.equal(placeOf(onLine({ placeRadiusKm: 51 })).city, null);
  assert.equal(placeOf(onLine({ placeRadiusKm: null })).city, null);
  assert.equal(
    placeOf(onLine({ network: null, placeRadiusKm: 20 })).city,
    'Example City'
  );
  assert.equal(placeOf(visitor({ placeRadiusKm: 20 })).city, null);
});

test('place: proxycheck’s place wins over a conflicting PostHog city', () => {
  const v = onLine({
    city: 'Example Far',
    region: 'Example Far Region',
    placeRadiusKm: 20,
    network: {
      ...LINE_NET,
      place: {
        city: 'Example Near (Industrial Layout)',
        region: 'Example Near Region',
        country: 'India',
        countryCode: 'IN',
      },
    },
  });
  assert.deepEqual(placeOf(v), {
    city: 'Example Near',
    region: 'Example Near Region',
    country: 'India',
    countryCode: 'IN',
  });
  assert.equal(placeWords(v, 'IN'), 'example near');
});

test('place: on mobile data even proxycheck’s city is the carrier’s hub, so only the region shows', () => {
  const v = visitor({
    network: {
      name: 'jio',
      kind: 'mobile',
      asn: null,
      org: null,
      place: {
        city: 'Example Hub',
        region: 'Example Region',
        country: 'India',
        countryCode: 'IN',
      },
    },
  });
  assert.equal(placeOf(v).city, null);
  assert.equal(placeWords(v, 'IN'), 'example region, city unknown');
});

test('place words: a city not known gives way to its region, and says so', () => {
  const guess = { city: 'Example City', region: 'Example Region' };
  assert.equal(placeWords(onLine({ ...guess, placeRadiusKm: 20 }), 'IN'), 'example city');
  assert.equal(
    placeWords(onLine({ ...guess, placeRadiusKm: 200 }), 'IN'),
    'example region, city unknown'
  );
  assert.equal(
    placeWords(onLine({ ...guess, placeRadiusKm: null }), 'IN'),
    'example region, city unknown'
  );
  const munich = {
    city: 'Example Town',
    countryCode: 'DE',
    country: 'Germany',
    placeRadiusKm: 500,
  };
  assert.equal(
    placeWords(onLine({ ...munich, region: 'Example Land' }), 'IN'),
    'example land, city unknown, de'
  );
  assert.equal(placeWords(onLine({ ...munich, region: null }), 'IN'), 'germany');
});

test('place words: the country only when it is not the usual one', () => {
  assert.equal(
    placeWords(onLine({ city: 'Example City', countryCode: 'IN' }), 'IN'),
    'example city'
  );
  assert.equal(
    placeWords(onLine({ city: 'London', countryCode: 'GB' }), 'IN'),
    'london, gb'
  );
  assert.equal(placeWords(onLine({ city: null, country: 'Germany' }), 'IN'), 'germany');
  assert.equal(placeWords(onLine({ city: null, country: null }), 'IN'), 'somewhere');
  const rows = [
    visitor({ countryCode: 'IN' }),
    visitor({ countryCode: 'US' }),
    visitor({ countryCode: 'IN' }),
  ];
  assert.equal(homeCountryOf(rows), 'IN');
  assert.equal(homeCountryOf([]), null);
});

test('a visitor’s name is the same on every load, short, and differs between visitors', () => {
  const ids = ['01938a7e-0000-7000-8000-000000000001', 'phx-reader', 'qa'];
  for (const id of ids) {
    assert.match(visitorName(id), /^[a-z]+-[a-z]+$/);
    assert.equal(visitorName(id), visitorName(id));
  }
  assert.equal(new Set(ids.map(visitorName)).size, ids.length);
});

test('when words, compared as instants and printed in the project’s own date', () => {
  const now = '2026-12-19T02:00:00.000000+05:30';
  assert.equal(whenWords('2026-12-19T01:55:00.000000+05:30', now), '5m ago');
  assert.equal(whenWords('2026-12-19T02:00:00.000000+05:30', now), '1m ago');
  assert.equal(whenWords('2026-12-18T23:00:00.000000+05:30', now), '3h ago');
  assert.equal(whenWords('2026-12-18T01:00:00.000000+05:30', now), 'yesterday');
  assert.equal(whenWords('2026-12-16T22:15:00.000000+05:30', now), '16 dec');
  assert.equal(
    whenWords('2026-01-01T00:00:00.000000+05:30', '2026-01-03T12:00:00+05:30'),
    '1 jan'
  );
});

test('group and network-kind labels', () => {
  assert.equal(groupLabel('loyalty', 'first-time'), 'first time');
  assert.equal(groupLabel('loyalty', 'came-back'), 'came back');
  assert.equal(groupLabel('loyalty', 'regular'), 'regulars');
  assert.equal(groupLabel('reads', 'home'), 'home page only');
  assert.equal(groupLabel('reads', 'blog'), 'blog');
  assert.equal(groupLabel('depth', 'end'), 'to the end');
  assert.equal(groupLabel('depth', 'part'), 'part of it');
  assert.equal(groupLabel('depth', 'glance'), 'a glance');
  assert.equal(groupLabel('network', 'mobile'), 'mobile data');
  assert.equal(groupLabel('network', 'line'), 'home or office line');
  assert.equal(groupLabel('network', 'vpn'), 'vpn or private relay');
  assert.equal(groupLabel('network', 'data-centre'), 'data centre');
  assert.equal(groupLabel('network', 'unknown'), 'unknown');
  assert.equal(networkKindWords('line'), 'home or office line');
});

const POPULATION = [
  visitor({
    id: 'a',
    lastSeen: '2026-12-18T09:00:00+05:30',
    loyalty: 'regular',
    reads: 'blog',
    depth: 'end',
  }),
  visitor({
    id: 'b',
    lastSeen: '2026-12-18T11:00:00+05:30',
    reads: 'daily',
    network: { name: 'airtel', kind: 'line', asn: null, org: null },
  }),
  visitor({
    id: 'c',
    lastSeen: '2026-12-18T10:00:00+05:30',
    reads: 'blog',
    network: null,
  }),
  visitor({
    id: 'me',
    lastSeen: '2026-12-18T12:00:00+05:30',
    mine: 'you',
    loyalty: 'regular',
    reads: 'daily',
  }),
  visitor({ id: 'home', lastSeen: '2026-12-18T08:00:00+05:30', mine: 'probably you' }),
  visitor({ id: 'bot', verdict: { kind: 'automated', why: 'data centre' } }),
  visitor({ id: 'old', current: false }),
  visitor({
    id: 'oldbot',
    current: false,
    verdict: { kind: 'automated', why: 'data centre' },
  }),
];

test('viewOf: current people only, mine left out, newest first', () => {
  const view = viewOf(POPULATION, { mine: false });
  assert.deepEqual(
    view.rows.map((v) => v.id),
    ['b', 'c', 'a']
  );
  assert.equal(view.total, 3);
  assert.deepEqual(view.left, { mine: 2, automated: 1 });
  assert.deepEqual(view.groups.loyalty, [
    { dim: 'loyalty', value: 'first-time', label: 'first time', people: 2 },
    { dim: 'loyalty', value: 'regular', label: 'regulars', people: 1 },
  ]);
  assert.deepEqual(
    view.groups.reads.map((g) => [g.value, g.people]),
    [
      ['blog', 2],
      ['daily', 1],
    ]
  );
  assert.deepEqual(
    view.groups.depth.map((g) => [g.value, g.people]),
    [
      ['end', 1],
      ['part', 2],
    ]
  );
  assert.deepEqual(
    view.groups.network.map((g) => [g.value, g.label, g.people]),
    [
      ['mobile', 'mobile data', 1],
      ['line', 'home or office line', 1],
      ['unknown', 'unknown', 1],
    ]
  );
  assert.deepEqual(view.networks, [
    { label: 'jio', count: 1 },
    { label: 'airtel', count: 1 },
  ]);
});

test('viewOf: with mine, the owner’s visitors count', () => {
  const view = viewOf(POPULATION, { mine: true });
  assert.deepEqual(
    view.rows.map((v) => v.id),
    ['me', 'b', 'c', 'a', 'home']
  );
  assert.deepEqual(view.left, { mine: 2, automated: 1 });
  assert.deepEqual(
    view.groups.reads.map((g) => [g.value, g.people]),
    [
      ['blog', 2],
      ['daily', 2],
      ['home', 1],
    ]
  );
});

test('viewOf: a group filters the rows, not the groups', () => {
  const view = viewOf(POPULATION, {
    mine: false,
    group: { dim: 'reads', value: 'blog' },
  });
  assert.deepEqual(
    view.rows.map((v) => v.id),
    ['c', 'a']
  );
  assert.equal(view.total, 2);
  assert.equal(view.groups.reads.length, 2);
  const net = viewOf(POPULATION, {
    mine: false,
    group: { dim: 'network', value: 'unknown' },
  });
  assert.deepEqual(
    net.rows.map((v) => v.id),
    ['c']
  );
});

test('viewOf: networks are the top five names', () => {
  const rows = ['a', 'b', 'b', 'c', 'd', 'e', 'f', 'f', 'f', ''].map((name, i) =>
    visitor({ id: `n${i}`, network: { name, kind: 'line', asn: null, org: null } })
  );
  assert.deepEqual(
    viewOf(rows, { mine: false }).networks.map((n) => n.label),
    ['f', 'b', 'a', 'c', 'd']
  );
});
