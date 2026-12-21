// lib/visitors/labels.ts: the groups a visitor falls in (loyalty, reads, depth),
// the tag on a row, the words the screens print, and viewOf, which picks the
// people a page counts by the label decided at the visit and groups them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Visitor } from '@/lib/visitors/read';
import {
  depthOf,
  deviceWords,
  groupLabel,
  homeCountryOf,
  loyaltyOf,
  networkKindWords,
  osVersionOf,
  placeOf,
  placeWords,
  readsOf,
  realAddressWords,
  sectionOf,
  sourceOf,
  sourceSiteOf,
  tagOf,
  uaParts,
  uaWords,
  viewOf,
  visitorName,
  whenWords,
} from '@/lib/visitors/labels';

function visitor(over: Partial<Visitor> = {}): Visitor {
  return {
    id: 'v',
    kind: 'reader',
    yourWifi: false,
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
    regionCode: null,
    placeRadiusKm: 20,
    countryCode: 'IN',
    country: 'India',
    zone: 'Asia/Kolkata',
    deviceType: 'Mobile',
    os: 'iOS',
    osVersion: '18.1',
    browser: 'Mobile Safari',
    browserVersion: 18,
    language: 'en-IN',
    screenWidth: 390,
    screenHeight: 844,
    script: 'ran',
    serverViews: 0,
    browserEvents: 4,
    postal: null,
    lat: null,
    lon: null,
    edge: { city: null, region: null, country: null, postal: null, lat: null, lon: null },
    userAgent: null,
    dayList: ['2026-12-18'],
    realIps: [],
    realIp: null,
    via: null,
    sameAs: [],
    paths: ['/'],
    network: { name: 'jio', kind: 'mobile', asn: 'AS64500', org: null },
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
      fpId: null,
      fpConfidence: null,
      webrtcIps: null,
    },
    groups: { loyalty: null, reads: null, depth: null, source: null },
    window: {
      views: new Map(),
      pages: [],
      scroll: new Map(),
      visits: new Map(),
      seconds: new Map(),
      sources: new Map(),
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

test('tag order: you, your wifi, regular, came back, none', () => {
  assert.equal(
    tagOf(visitor({ kind: 'you', yourWifi: true, loyalty: 'regular' })),
    'you'
  );
  assert.equal(tagOf(visitor({ yourWifi: true, loyalty: 'regular' })), 'your wifi');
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
  const d = (os: string | null, deviceType: string | null) =>
    deviceWords(visitor({ os, deviceType, screenWidth: null, screenHeight: null }));
  assert.equal(d('iOS', 'Mobile'), 'iphone');
  assert.equal(d('iOS', 'Tablet'), 'ipad');
  assert.equal(d('Android', 'Mobile'), 'android phone');
  assert.equal(d('Android', 'Tablet'), 'android tablet');
  assert.equal(d('Mac OS X', 'Desktop'), 'mac');
  assert.equal(d('Windows', 'Desktop'), 'windows pc');
  assert.equal(d('Linux', 'Desktop'), 'linux pc');
  assert.equal(d('Chrome OS', 'Desktop'), 'chromebook');
  assert.equal(d('Plan 9', 'Mobile'), 'phone');
  assert.equal(d(null, 'Tablet'), 'tablet');
  assert.equal(d(null, 'Desktop'), 'computer');
  assert.equal(d(null, null), 'unknown device');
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
  const mac = { os: 'Mac OS X', deviceType: 'Desktop' };
  assert.equal(deviceWords(withFacts(mac, { touchPoints: '5' })), 'ipad');
  assert.equal(deviceWords(withFacts(mac, { touchPoints: '1' })), 'mac');
  assert.equal(deviceWords(withFacts(mac, { touchPoints: null })), 'mac');
});

test('device words: a Mac is named by its chip when the GPU string gives it', () => {
  const mac = { os: 'Mac OS X', deviceType: 'Desktop' };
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

test('device words: a Mac laptop by its screen, with the chip when the GPU names it', () => {
  // 1470 × 956 is the 13-inch MacBook Air's default (M2 and later): the
  // owner's own MacBook Air (Mac17,3, Apple M5) reports exactly this.
  const air = {
    os: 'Mac OS X',
    deviceType: 'Desktop',
    screenWidth: 1470,
    screenHeight: 956,
  };
  assert.equal(deviceWords(withFacts(air, { gpu: 'Apple M5' })), 'macbook air 13 (m5)');
  assert.equal(
    deviceWords(
      withFacts(air, {
        gpu: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M4, Unspecified Version)',
      })
    ),
    'macbook air 13 (m4)'
  );
  assert.equal(deviceWords(withFacts(air, { gpu: 'Apple GPU' })), 'macbook air 13');
  // Any other size, or an external display: the chip only.
  assert.equal(
    deviceWords(
      withFacts({ ...air, screenWidth: 2560, screenHeight: 1440 }, { gpu: 'Apple M5' })
    ),
    'mac (m5)'
  );
});

test('the macOS version from the browser’s own platform version, not the frozen 10.15.7', () => {
  const mac = {
    os: 'Mac OS X',
    deviceType: 'Desktop',
    osVersion: '10.15.7',
  };
  assert.equal(osVersionOf(withFacts(mac, { platformVersion: '26.4.1' })), '26.4.1');
  assert.equal(osVersionOf(withFacts(mac, { platformVersion: null })), '10.15.7');
  // Windows reports its platform version on another scale: PostHog's stays.
  const pc = { os: 'Windows', deviceType: 'Desktop', osVersion: '10' };
  assert.equal(osVersionOf(withFacts(pc, { platformVersion: '15.0.0' })), '10');
});

const UA = {
  macChrome:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
  macSafari:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.4 Safari/605.1.15',
  iphone:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.4 Mobile/15E148 Safari/604.1',
  iphoneChrome:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/143.0.0.0 Mobile/15E148 Safari/604.1',
  ipad: 'Mozilla/5.0 (iPad; CPU OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.4 Mobile/15E148 Safari/604.1',
  androidPhone:
    'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36',
  androidTablet:
    'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
  windowsEdge:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0',
  linuxFirefox: 'Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0',
};

test('uaWords: the device and browser a user agent names', () => {
  assert.equal(uaWords(UA.macChrome), 'mac · chrome');
  assert.equal(uaWords(UA.macSafari), 'mac · safari');
  assert.equal(uaWords(UA.iphone), 'iphone · safari');
  assert.equal(uaWords(UA.iphoneChrome), 'iphone · chrome');
  assert.equal(uaWords(UA.ipad), 'ipad · safari');
  assert.equal(uaWords(UA.androidPhone), 'android phone · chrome');
  assert.equal(uaWords(UA.androidTablet), 'android tablet · chrome');
  assert.equal(uaWords(UA.windowsEdge), 'windows pc · edge');
  assert.equal(uaWords(UA.linuxFirefox), 'linux pc · firefox');
  assert.equal(
    uaWords('Mozilla/5.0 (Mobile; rv:48.0) Gecko/48.0 Firefox/48.0'),
    'phone · firefox'
  );
  assert.equal(uaWords('something else'), 'unknown device');
  assert.equal(uaWords(''), 'unknown device');
});

test('uaParts: the same in PostHog’s own words, so the cards count them alike', () => {
  assert.deepEqual(uaParts(UA.macChrome), {
    browser: 'Chrome',
    os: 'Mac OS X',
    deviceType: 'Desktop',
  });
  assert.deepEqual(uaParts(UA.iphone), {
    browser: 'Mobile Safari',
    os: 'iOS',
    deviceType: 'Mobile',
  });
  assert.deepEqual(uaParts(UA.ipad), {
    browser: 'Mobile Safari',
    os: 'iOS',
    deviceType: 'Tablet',
  });
  assert.deepEqual(uaParts(UA.windowsEdge), {
    browser: 'Microsoft Edge',
    os: 'Windows',
    deviceType: 'Desktop',
  });
  assert.deepEqual(uaParts('curl/8.0'), { browser: null, os: null, deviceType: null });
});

test('device words: a reader whose script was blocked is named from the server’s user agent', () => {
  const v = visitor({
    script: 'blocked',
    os: 'iOS',
    deviceType: 'Mobile',
    screenWidth: null,
    screenHeight: null,
    userAgent: UA.iphone,
  });
  assert.equal(deviceWords(v), 'iphone · safari');
  assert.equal(deviceWords({ ...v, userAgent: null }), 'iphone');
});

test('device words: an Android device is named by the model its browser reports', () => {
  const android = (deviceType: string, model: string | null) =>
    deviceWords(withFacts({ os: 'Android', deviceType }, { model }));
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

const NO_EDGE = visitor().edge;
const NO_PLACE = {
  city: null,
  roughCity: null,
  region: null,
  country: null,
  countryCode: null,
};

/** The reported case: proxycheck put a Delhi reader in Mangaluru, 1,765 km off. */
const DELHI = {
  city: 'New Delhi',
  region: 'National Capital Territory of Delhi',
  regionCode: 'DL',
  country: 'India',
  countryCode: 'IN',
  lat: 28.6327,
  lon: 77.2198,
  edge: {
    ...NO_EDGE,
    city: 'Delhi',
    region: 'DL',
    country: 'IN',
    lat: 28.65195,
    lon: 77.23149,
  },
};
const MANGALURU = {
  city: 'Mangaluru',
  region: 'Karnataka',
  regionCode: 'KA',
  country: 'India',
  countryCode: 'IN',
  lat: 12.9141,
  lon: 74.856,
};

test('place: the city two databases put within 50 km wins over the third', () => {
  const jio = { name: 'jio', kind: 'mobile' as const, asn: null, org: null };
  const phone = visitor({ ...DELHI, network: { ...jio, place: MANGALURU } });
  assert.deepEqual(placeOf(phone), {
    city: null,
    roughCity: 'New Delhi',
    region: 'National Capital Territory of Delhi',
    country: 'India',
    countryCode: 'IN',
  });
  // On mobile data even an agreed city is the carrier's hub: only roughly there.
  assert.equal(placeWords(phone, 'IN'), '≈ new delhi');
  const line = visitor({ ...DELHI, network: { ...LINE_NET, place: MANGALURU } });
  assert.equal(placeWords(line, 'IN'), 'new delhi');
});

test('place: PostHog odd one out, Vercel and proxycheck agree', () => {
  const v = onLine({
    city: 'Shillong',
    region: 'Meghalaya',
    regionCode: 'ML',
    lat: 25.5679,
    lon: 91.8787,
    edge: {
      ...NO_EDGE,
      city: 'Patna',
      region: 'BR',
      country: 'IN',
      lat: 25.59408,
      lon: 85.13563,
    },
    network: {
      ...LINE_NET,
      place: {
        city: 'Patna',
        region: 'Bihar',
        regionCode: 'BR',
        country: 'India',
        countryCode: 'IN',
        lat: 25.59,
        lon: 85.13,
      },
    },
  });
  assert.deepEqual(placeOf(v), {
    city: 'Patna',
    roughCity: null,
    region: 'Bihar',
    country: 'India',
    countryCode: 'IN',
  });
});

test('place: cities that clash show the state two agree on, else the country', () => {
  const haryana = onLine({
    city: 'Rohtak',
    region: 'Haryana',
    regionCode: 'HR',
    lat: 28.8964,
    lon: 76.5909,
    edge: {
      ...NO_EDGE,
      city: 'Ambāla',
      region: 'HR',
      country: 'IN',
      lat: 30.36099,
      lon: 76.79782,
    },
  });
  assert.equal(placeWords(haryana, 'IN'), 'haryana, city unknown');

  const india = onLine({
    city: 'Example A',
    region: 'Example Region A',
    regionCode: 'AA',
    lat: 10,
    lon: 70,
    edge: {
      ...NO_EDGE,
      city: 'Example B',
      region: 'BB',
      country: 'IN',
      lat: 12,
      lon: 72,
    },
    network: {
      ...LINE_NET,
      place: {
        city: 'Example C',
        region: 'Example Region C',
        regionCode: 'CC',
        country: 'India',
        countryCode: 'IN',
        lat: 14,
        lon: 74,
      },
    },
  });
  assert.equal(placeWords(india, 'IN'), 'india');

  const apart = onLine({
    city: 'Example Town',
    country: 'Germany',
    countryCode: 'DE',
    lat: 48,
    lon: 11,
    edge: { ...NO_EDGE, city: 'Example Port', country: 'JP', lat: 35, lon: 139 },
  });
  assert.deepEqual(placeOf(apart), NO_PLACE);
  assert.equal(placeWords(apart, 'IN'), 'somewhere');
});

test('place: an agreed city borrows a state or country name only where the codes agree', () => {
  // Delhi and Noida are 12 km apart, in two states.
  const noida = onLine({
    city: 'Mumbai',
    region: 'Maharashtra',
    regionCode: 'MH',
    lat: 19.07,
    lon: 72.88,
    edge: {
      ...NO_EDGE,
      city: 'Delhi',
      region: 'DL',
      country: 'IN',
      lat: 28.652,
      lon: 77.231,
    },
    network: {
      ...LINE_NET,
      place: {
        city: 'Noida',
        region: 'Uttar Pradesh',
        regionCode: 'UP',
        country: 'India',
        countryCode: 'IN',
        lat: 28.58,
        lon: 77.33,
      },
    },
  });
  assert.deepEqual(placeOf(noida), {
    city: 'Delhi',
    roughCity: null,
    region: null,
    country: 'India',
    countryCode: 'IN',
  });
  // Singapore and Johor Bahru are 21 km apart, in two countries.
  const border = onLine({
    city: null,
    region: null,
    country: null,
    countryCode: null,
    edge: { ...NO_EDGE, city: 'Singapore', country: 'SG', lat: 1.29, lon: 103.85 },
    network: {
      ...LINE_NET,
      place: {
        city: 'Johor Bahru',
        region: 'Johor',
        regionCode: '01',
        country: 'Malaysia',
        countryCode: 'MY',
        lat: 1.46,
        lon: 103.76,
      },
    },
  });
  assert.deepEqual(placeOf(border), {
    city: 'Singapore',
    roughCity: null,
    region: null,
    country: null,
    countryCode: 'SG',
  });
});

test('place: a lone city that another database puts in another state or country is not shown', () => {
  // Two say Delhi without a city; proxycheck alone says Mangaluru.
  const state = onLine({
    city: null,
    region: 'Delhi',
    regionCode: 'DL',
    edge: { ...NO_EDGE, region: 'DL', country: 'IN' },
    network: { ...LINE_NET, place: MANGALURU },
  });
  assert.equal(placeWords(state, 'IN'), 'delhi, city unknown');
  const abroad = onLine({
    city: 'Delhi',
    edge: { ...NO_EDGE, country: 'US' },
  });
  assert.equal(placeWords(abroad, 'IN'), 'somewhere');
  // A database without a country code contradicts nobody.
  const uncoded = onLine({
    city: null,
    region: null,
    country: null,
    countryCode: null,
    edge: { ...NO_EDGE, country: 'IN' },
    network: {
      ...LINE_NET,
      place: {
        ...MANGALURU,
        city: 'Delhi',
        region: null,
        regionCode: null,
        countryCode: null,
      },
    },
  });
  assert.deepEqual(placeOf(uncoded), {
    city: null,
    roughCity: 'Delhi',
    region: null,
    country: 'India',
    countryCode: 'IN',
  });
});

test('place: a state is shared only within one country; one database alone names its state', () => {
  const twoCountries = onLine({
    city: 'Example A',
    region: 'Example Region A',
    regionCode: '01',
    country: 'Germany',
    countryCode: 'DE',
    edge: { ...NO_EDGE, city: 'Example B', region: '01', country: 'MY' },
  });
  assert.equal(placeWords(twoCountries, 'IN'), 'somewhere');
  const alone = onLine({
    city: null,
    region: 'Example Land',
    countryCode: 'DE',
    country: 'Germany',
  });
  assert.equal(placeWords(alone, 'IN'), 'example land, city unknown, de');
});

test('place words: a city only one database names is roughly there', () => {
  assert.equal(placeWords(onLine({ placeRadiusKm: 20 }), 'IN'), '≈ example city');
  // PostHog names only the country, Vercel the city in it.
  const sweden = onLine({
    city: null,
    country: 'Sweden',
    countryCode: 'SE',
    edge: { ...NO_EDGE, city: 'Stockholm', region: 'AB', country: 'SE' },
  });
  assert.equal(placeWords(sweden, 'IN'), '≈ stockholm, se');
});

test('place: two points agree up to 50 km apart and not beyond', () => {
  const at = (lat: number) =>
    onLine({
      lat: 0,
      lon: 0,
      edge: { ...NO_EDGE, city: 'Example Other', country: 'IN', lat, lon: 0 },
    });
  assert.equal(placeOf(at(0.449)).city, 'Example City');
  assert.equal(placeOf(at(0.46)).city, null);
});

test('place: without a point, the same city name in the same country agrees', () => {
  const v = onLine({
    city: 'example city',
    lat: 20,
    lon: 78,
    edge: { ...NO_EDGE, city: 'Example Far', country: 'IN', lat: 23.6, lon: 78 },
    network: {
      ...LINE_NET,
      place: {
        city: 'Example City',
        region: null,
        regionCode: null,
        country: 'India',
        countryCode: 'IN',
        lat: null,
        lon: null,
      },
    },
  });
  assert.equal(placeOf(v).city, 'example city');
});

test('place: behind a VPN the real address’s place is shown, never the VPN’s', () => {
  const vpn = { name: 'example vpn', kind: 'vpn' as const, asn: null, org: null };
  const real = visitor({
    city: 'Example Exit',
    region: 'Example Exit Region',
    country: 'Netherlands',
    countryCode: 'NL',
    placeRadiusKm: 10,
    realIp: '198.51.100.20',
    via: vpn,
    edge: { ...NO_EDGE, city: 'Example Exit', country: 'NL' },
    network: {
      ...LINE_NET,
      place: {
        city: 'Example Home (Sector 5)',
        region: 'Example Home Region',
        regionCode: null,
        country: 'India',
        countryCode: 'IN',
        lat: null,
        lon: null,
      },
    },
  });
  // Only proxycheck's word counts, and one database alone is roughly there.
  assert.equal(placeWords(real, 'IN'), '≈ example home');
  // No place for the real address: PostHog's place is the VPN's, so nothing shows.
  const bare = { ...real, network: LINE_NET };
  assert.deepEqual(placeOf(bare), NO_PLACE);
  assert.equal(placeWords(bare, 'IN'), 'somewhere');
  assert.equal(realAddressWords(real), 'real address 198.51.100.20');
  assert.equal(realAddressWords(visitor()), null);
});

test('place words: the country only when it is not the usual one', () => {
  assert.equal(
    placeWords(onLine({ city: 'Example City', countryCode: 'IN' }), 'IN'),
    '≈ example city'
  );
  assert.equal(
    placeWords(onLine({ city: 'London', countryCode: 'GB' }), 'IN'),
    '≈ london, gb'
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
    kind: 'you',
    lastSeen: '2026-12-18T12:00:00+05:30',
    loyalty: 'regular',
    reads: 'daily',
  }),
  visitor({ id: 'me2', kind: 'you', lastSeen: '2026-12-18T08:00:00+05:30' }),
  visitor({ id: 'bot', kind: 'automated' }),
  visitor({ id: 'glance', kind: 'quick look', lastSeen: '2026-12-18T07:00:00+05:30' }),
  visitor({ id: 'glance2', kind: 'quick look', lastSeen: '2026-12-18T06:00:00+05:30' }),
  visitor({ id: 'new', kind: null }),
  visitor({ id: 'old', current: false }),
  visitor({ id: 'oldbot', current: false, kind: 'automated' }),
  visitor({ id: 'oldglance', current: false, kind: 'quick look' }),
];

test('viewOf: current readers only, the rest counted as left out, newest first', () => {
  const view = viewOf(POPULATION, { mine: false });
  assert.deepEqual(
    view.rows.map((v) => v.id),
    ['b', 'c', 'a']
  );
  assert.equal(view.total, 3);
  assert.deepEqual(view.left, { mine: 2, automated: 1, quick: 2, unlabelled: 1 });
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

// V's wifi hides nobody: only `visitor_kind` decides who counts.
test('viewOf: a reader on V’s wifi counts as a reader, tagged, never left out', () => {
  const view = viewOf([visitor({ id: 'neighbour', yourWifi: true })], { mine: false });
  assert.deepEqual(
    view.rows.map((v) => [v.id, tagOf(v)]),
    [['neighbour', 'your wifi']]
  );
  assert.deepEqual(view.left, { mine: 0, automated: 0, quick: 0, unlabelled: 0 });
});

test('viewOf: quick looks are their own list, and `mine` adds nothing to it', () => {
  for (const mine of [false, true]) {
    const view = viewOf(POPULATION, { mine, kind: 'quick look' });
    assert.deepEqual(
      view.rows.map((v) => v.id),
      ['glance', 'glance2']
    );
    assert.deepEqual(view.left, { mine: 2, automated: 1, quick: 2, unlabelled: 1 });
  }
});

test('viewOf: with mine, the owner’s visitors count', () => {
  const view = viewOf(POPULATION, { mine: true });
  assert.deepEqual(
    view.rows.map((v) => v.id),
    ['me', 'b', 'c', 'a', 'me2']
  );
  assert.deepEqual(view.left, { mine: 2, automated: 1, quick: 2, unlabelled: 1 });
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

test('viewOf: a reader whose script was blocked is in no depth group, only in the others', () => {
  const rows = [
    visitor({ id: 'reader', depth: 'part' }),
    visitor({ id: 'blocked', script: 'blocked', depth: 'glance', reading: [] }),
  ];
  const view = viewOf(rows, { mine: false });
  assert.deepEqual(
    view.groups.depth.map((g) => [g.value, g.people]),
    [['part', 1]]
  );
  assert.equal(
    view.groups.loyalty.reduce((n, g) => n + g.people, 0),
    2
  );
  const glance = viewOf(rows, { mine: false, group: { dim: 'depth', value: 'glance' } });
  assert.deepEqual(glance.rows, []);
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
