// Covers lib/visitor-facts.ts: the device facts instrumentation-client.ts
// sends as person properties, and the memo that keeps it from resending them
// on every page load. Everything the browser would provide is faked here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  adblockFact,
  arrivalFacts,
  basicFacts,
  changedSince,
  fingerprintFacts,
  gpuFact,
  hintFacts,
  inAppBrowser,
  keyboardFact,
  keyboardLayout,
  mediaFacts,
  moreFacts,
  srflxAddresses,
  storageFacts,
  webrtcFacts,
} from '@/lib/visitor-facts';

// Media queries a desktop Chrome in dark mode matches.
const MATCHED = new Set([
  '(prefers-color-scheme: dark)',
  '(prefers-contrast: no-preference)',
  '(forced-colors: none)',
  '(pointer: fine)',
]);

const fullWindow = {
  navigator: {
    deviceMemory: 8,
    hardwareConcurrency: 10,
    maxTouchPoints: 0,
    languages: ['en-IN', 'en', 'hi', 'fr', 'de', 'es', 'it'],
    connection: { effectiveType: '4g', downlink: 9.5, rtt: 50, saveData: false },
  },
  devicePixelRatio: 2.6666667,
  screen: { colorDepth: 30 },
  matchMedia: (query: string) => ({ matches: MATCHED.has(query) }),
};

test('basicFacts reads everything a full browser offers', () => {
  assert.deepEqual(basicFacts(fullWindow), {
    device_memory_gb: 8,
    device_cores: 10,
    device_touch_points: 0,
    languages: 'en-IN, en, hi, fr, de',
    connection: '4g',
    connection_downlink: 9.5,
    connection_rtt: 50,
    save_data: false,
    device_pixel_ratio: 2.67,
    device_color_depth: 30,
    prefers_dark: true,
    prefers_reduced_motion: false,
    prefers_contrast: 'no-preference',
    prefers_forced_colors: false,
    pointer: 'fine',
  });
});

test('basicFacts leaves out a media feature the browser does not know', () => {
  // An unknown feature matches no value, so "no preference" must not be assumed.
  const facts = basicFacts({ navigator: {}, matchMedia: () => ({ matches: false }) });
  assert.deepEqual(facts, { prefers_dark: false, prefers_reduced_motion: false });
  const reduced = basicFacts({
    navigator: {},
    matchMedia: (q) => ({
      matches: ['(prefers-reduced-data: reduce)', '(forced-colors: active)'].includes(q),
    }),
  });
  assert.equal(reduced.prefers_reduced_data, true);
  assert.equal(reduced.prefers_forced_colors, true);
});

test('basicFacts omits whatever the browser does not give', () => {
  assert.deepEqual(basicFacts({ navigator: {} }), {});
  assert.deepEqual(basicFacts({ navigator: { languages: [] } }), {});
});

test('hintFacts maps the high-entropy client hints', async () => {
  const asked: string[][] = [];
  const nav = {
    userAgentData: {
      getHighEntropyValues: async (hints: string[]) => {
        asked.push(hints);
        return {
          model: 'Pixel 9',
          platformVersion: '15.0.0',
          architecture: 'arm',
          bitness: '64',
          formFactors: ['Mobile'],
        };
      },
    },
  };
  assert.deepEqual(await hintFacts(nav), {
    device_model: 'Pixel 9',
    device_platform_version: '15.0.0',
    device_arch: 'arm 64',
    device_form: 'Mobile',
  });
  assert.deepEqual(asked, [
    ['model', 'platformVersion', 'architecture', 'bitness', 'formFactors'],
  ]);
});

test('hintFacts drops an empty model, as desktop Chrome reports it', async () => {
  const nav = {
    userAgentData: {
      getHighEntropyValues: async () => ({
        model: '',
        platformVersion: '15.5.0',
        architecture: 'arm',
        bitness: '64',
        formFactors: ['Desktop'],
      }),
    },
  };
  assert.deepEqual(await hintFacts(nav), {
    device_platform_version: '15.5.0',
    device_arch: 'arm 64',
    device_form: 'Desktop',
  });
});

test('hintFacts is empty when the API is absent, rejects or throws', async () => {
  assert.deepEqual(await hintFacts({}), {});
  assert.deepEqual(
    await hintFacts({
      userAgentData: { getHighEntropyValues: () => Promise.reject(new Error('no')) },
    }),
    {}
  );
  assert.deepEqual(
    await hintFacts({
      userAgentData: {
        getHighEntropyValues: () => {
          throw new Error('no');
        },
      },
    }),
    {}
  );
});

type FakeGl = {
  RENDERER: number;
  getExtension(name: string): unknown;
  getParameter(p: number): unknown;
};

const docWith = (getContext: () => FakeGl | null) => ({
  createElement: () => ({ getContext }),
});

test('gpuFact reads the unmasked renderer and caps it at 120 characters', () => {
  const lost: string[] = [];
  const gl: FakeGl = {
    RENDERER: 7937,
    getExtension: (name) =>
      name === 'WEBGL_debug_renderer_info'
        ? { UNMASKED_RENDERER_WEBGL: 37446 }
        : name === 'WEBGL_lose_context'
          ? { loseContext: () => lost.push('lost') }
          : null,
    getParameter: (p) =>
      p === 37446 ? `ANGLE (Apple, Apple M3 Pro${'x'.repeat(200)})` : 'WebKit WebGL',
  };
  const facts = gpuFact(docWith(() => gl));
  assert.equal(
    facts.device_gpu,
    `ANGLE (Apple, Apple M3 Pro${'x'.repeat(200)})`.slice(0, 120)
  );
  assert.deepEqual(lost, ['lost']);
});

test('gpuFact falls back to the masked renderer without the debug extension', () => {
  const gl: FakeGl = {
    RENDERER: 7937,
    getExtension: () => null,
    getParameter: (p) => (p === 7937 ? 'Apple GPU' : null),
  };
  assert.deepEqual(gpuFact(docWith(() => gl)), { device_gpu: 'Apple GPU' });
});

test('gpuFact is empty without WebGL or when the canvas throws', () => {
  assert.deepEqual(gpuFact(docWith(() => null)), {});
  assert.deepEqual(
    gpuFact(
      docWith(() => {
        throw new Error('blocked');
      })
    ),
    {}
  );
  assert.deepEqual(
    gpuFact({
      createElement: () => {
        throw new Error('no dom');
      },
    }),
    {}
  );
});

function memoryStorage() {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => void items.set(k, v),
  };
}

test('changedSince is true once per value and stores it', () => {
  const s = memoryStorage();
  assert.equal(changedSince(s, 'ph-facts', 'a'), true);
  assert.equal(s.items.get('ph-facts'), 'a');
  assert.equal(changedSince(s, 'ph-facts', 'a'), false);
  assert.equal(changedSince(s, 'ph-facts', 'b'), true);
  assert.equal(s.items.get('ph-facts'), 'b');
  assert.equal(changedSince(s, 'ph-facts', 'b'), false);
});

test('changedSince is true without storing when storage is missing or throws', () => {
  assert.equal(changedSince(null, 'ph-facts', '1'), true);
  const throwing = {
    getItem: (): string | null => {
      throw new Error('denied');
    },
    setItem: () => {
      throw new Error('denied');
    },
  };
  assert.equal(changedSince(throwing, 'ph-facts', '1'), true);
  assert.equal(changedSince(throwing, 'ph-facts', '1'), true);
  const full = {
    getItem: () => null,
    setItem: () => {
      throw new Error('quota');
    },
  };
  assert.equal(changedSince(full, 'ph-facts', '1'), true);
});

// The shape FingerprintJS's agent.get() resolves to, with the kinds of
// component value it really returns: strings, numbers, arrays, objects,
// booleans and errored sources.
const fingerprint = {
  visitorId: '0f1e2d3c4b5a69788796a5b4c3d2e1f0',
  confidence: { score: 0.4567, comment: 'example' },
  components: {
    platform: { value: 'MacIntel', duration: 0 },
    hardwareConcurrency: { value: 10, duration: 0 },
    timezone: { value: 'x'.repeat(250), duration: 1 },
    screenResolution: { value: [1470, 956], duration: 0 },
    canvas: { value: { winding: true, geometry: 'data:', text: 'data:' }, duration: 9 },
    cookiesEnabled: { value: true, duration: 0 },
    audio: { error: new Error('suspended'), duration: 3 },
  },
  version: '5.3.0',
};

/** First 8 hex characters of SHA-256 of `value`'s JSON, computed independently. */
const hash8 = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 8);

test('fingerprintFacts maps id, rounded confidence and every component', async () => {
  const facts = await fingerprintFacts(async () => fingerprint);
  assert.deepEqual(facts, {
    fp_id: '0f1e2d3c4b5a69788796a5b4c3d2e1f0',
    fp_confidence: 0.46,
    fp_platform: 'MacIntel',
    fp_hardwareConcurrency: 10,
    fp_timezone: 'x'.repeat(200),
    fp_screenResolution: hash8([1470, 956]),
    fp_canvas: hash8({ winding: true, geometry: 'data:', text: 'data:' }),
    fp_cookiesEnabled: hash8(true),
  });
  assert.equal('fp_audio' in facts, false);
});

// Real user agents of in-app browsers, as they reach a site.
const IN_APP: [string, string][] = [
  [
    'facebook',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/470.0.0.40.97;FBBV/614123456;FBDV/iPhone15,2;FBMD/iPhone;FBSN/iOS;FBSV/17.5;FBSS/3;FBCR/;FBID/phone;FBLC/en_US;FBOP/80]',
  ],
  [
    'facebook',
    'Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A.240805.005; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/127.0.6533.103 Mobile Safari/537.36 [FB_IAB/FB4A;FBAV/478.0.0.40.107;]',
  ],
  [
    'instagram',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 339.0.3.12.91 (iPhone14,5; iOS 17_5_1; en_US; en; scale=3.00; 1170x2532; 618321580; IABMV/1)',
  ],
  [
    'instagram',
    'Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A.240805.005; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/127.0.6533.103 Mobile Safari/537.36 Instagram 343.0.0.33.101 Android (34/14; 420dpi; 1080x2400; Google/google; Pixel 8; shiba; shiba; en_US; 624263437)',
  ],
  [
    'linkedin',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [LinkedInApp]/9.30.1350',
  ],
  [
    'twitter',
    'Mozilla/5.0 (Linux; Android 13; SM-S918B Build/TP1A.220624.014; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.6099.230 Mobile Safari/537.36 TwitterAndroid',
  ],
  [
    'twitter',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Twitter for iPhone/10.48',
  ],
  [
    'snapchat',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Snapchat/13.10.0.38 (like Safari/8618.1.15.10.15, panda)',
  ],
  [
    'tiktok',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 musical_ly_35.2.0 JsSdk/2.0 NetType/WIFI Channel/App Store ByteLocale/en Region/US ByteFullLocale/en-US isDarkMode/0 WKWebView/1 BytedanceWebview/d8a21c6 FalconTag/',
  ],
  [
    'tiktok',
    'Mozilla/5.0 (Linux; Android 14; SM-A546E Build/UP1A.231005.007; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.6478.122 Mobile Safari/537.36 trill_350103 JsSdk/1.0 NetType/WIFI Channel/googleplay AppName/trill app_version/35.1.3 ByteLocale/en ByteFullLocale/en Region/IN AppId/1180 Spark/1.5.8.3-bugfix AppVersion/35.1.3 BytedanceWebview/d8a21c6',
  ],
  [
    'line',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Safari Line/14.10.0',
  ],
  [
    'wechat',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.49(0x18003137) NetType/WIFI Language/en',
  ],
  [
    'telegram',
    'Mozilla/5.0 (Linux; Android 14; SM-A546E Build/UP1A.231005.007; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/126.0.6478.122 Mobile Safari/537.36 Telegram-Android/11.0.0 (Samsung SM-A546E; Android 14; SDK 34; AVERAGE)',
  ],
  [
    'google app',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) GSA/321.0.648017773 Mobile/15E148 Safari/604.1',
  ],
  [
    'android webview',
    'Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A.240805.005; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/127.0.6533.103 Mobile Safari/537.36',
  ],
];

const PLAIN_BROWSERS = [
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.4 Safari/605.1.15',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1',
  'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:146.0) Gecko/20100101 Firefox/146.0',
  // The CriOS shell on iPhone is Chrome, not an app's web view.
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/143.0.7499.92 Mobile/15E148 Safari/604.1',
];

test('inAppBrowser names the app a link was opened in', () => {
  for (const [app, ua] of IN_APP) assert.equal(inAppBrowser(ua), app, ua);
});

test('inAppBrowser is null for a real browser', () => {
  for (const ua of PLAIN_BROWSERS) assert.equal(inAppBrowser(ua), null, ua);
  assert.equal(inAppBrowser(''), null);
});

/** An Intl whose formatter resolves to `options`. */
const fakeIntl = (options: Record<string, string>) => ({
  DateTimeFormat: function () {
    return { resolvedOptions: () => options };
  } as unknown as typeof Intl.DateTimeFormat,
});

test('moreFacts reads the clock format, time zone, automation flag, PDF viewer and app', () => {
  const facts = moreFacts({
    navigator: {
      userAgent: IN_APP[2][1],
      webdriver: false,
      pdfViewerEnabled: true,
    },
    Intl: fakeIntl({
      locale: 'en-IN',
      calendar: 'gregory',
      numberingSystem: 'latn',
      hourCycle: 'h12',
      timeZone: 'Asia/Kolkata',
    }),
  });
  assert.deepEqual(facts, {
    intl_locale: 'en-IN',
    intl_calendar: 'gregory',
    intl_numbering: 'latn',
    intl_hour_cycle: 'h12',
    intl_zone: 'Asia/Kolkata',
    webdriver: false,
    pdf_viewer: true,
    in_app: 'instagram',
  });
});

test('moreFacts skips what the browser lacks and never throws', () => {
  assert.deepEqual(moreFacts({ navigator: {} }), {});
  const broken = {
    DateTimeFormat: function () {
      throw new RangeError('bad locale');
    } as unknown as typeof Intl.DateTimeFormat,
  };
  assert.deepEqual(
    moreFacts({ navigator: { userAgent: PLAIN_BROWSERS[0] }, Intl: broken }),
    {}
  );
});

test('arrivalFacts keeps the referrer and the campaign tags of the first visit', () => {
  assert.deepEqual(
    arrivalFacts(
      `https://news.example/item?id=1&x=${'y'.repeat(400)}`,
      '?utm_source=newsletter&ref=x&utm_medium=email&utm_campaign=dec'
    ),
    {
      arrival_ref: `https://news.example/item?id=1&x=${'y'.repeat(400)}`.slice(0, 300),
      arrival_utm: 'utm_source=newsletter, utm_medium=email, utm_campaign=dec',
    }
  );
  assert.deepEqual(arrivalFacts('', ''), { arrival_ref: '$direct', arrival_utm: 'none' });
});

/** A layout map holding `keys` (code → character). */
const layoutOf = (keys: Record<string, string>) => (code: string) => keys[code];

test('keyboardLayout names the common layouts from six keys', () => {
  const us = { KeyQ: 'q', KeyW: 'w', KeyY: 'y', KeyZ: 'z', KeyA: 'a', KeyM: 'm' };
  assert.equal(keyboardLayout(layoutOf(us)), 'qwerty');
  assert.equal(keyboardLayout(layoutOf({ ...us, KeyY: 'z', KeyZ: 'y' })), 'qwertz');
  assert.equal(
    keyboardLayout(layoutOf({ ...us, KeyQ: 'a', KeyW: 'z', KeyA: 'q', KeyM: ',' })),
    'azerty'
  );
  assert.equal(
    keyboardLayout(
      layoutOf({ KeyQ: "'", KeyW: ',', KeyY: 'f', KeyZ: ';', KeyA: 'a', KeyM: 'm' })
    ),
    'dvorak'
  );
  assert.equal(keyboardLayout(layoutOf({ ...us, KeyY: 'j' })), 'colemak');
  // Any other layout: the six characters as they are.
  assert.equal(
    keyboardLayout(
      layoutOf({ KeyQ: 'й', KeyW: 'ц', KeyY: 'н', KeyZ: 'я', KeyA: 'ф', KeyM: 'ь' })
    ),
    'йцняфь'
  );
  assert.equal(keyboardLayout(layoutOf({})), null);
});

test('keyboardFact reads the layout map, and is empty without one or when it hangs', async () => {
  const map = new Map(
    Object.entries({ KeyQ: 'q', KeyW: 'w', KeyY: 'z', KeyZ: 'y', KeyA: 'a', KeyM: 'm' })
  );
  assert.deepEqual(await keyboardFact({ keyboard: { getLayoutMap: async () => map } }), {
    kbd_layout: 'qwertz',
  });
  assert.deepEqual(await keyboardFact({}), {});
  assert.deepEqual(
    await keyboardFact({
      keyboard: {
        getLayoutMap: () => {
          throw new Error('not top level');
        },
      },
    }),
    {}
  );
  const started = Date.now();
  assert.deepEqual(
    await keyboardFact({ keyboard: { getLayoutMap: () => new Promise(() => {}) } }, 30),
    {}
  );
  assert.ok(Date.now() - started < 400);
});

const GIB = 1024 ** 3;

test('storageFacts reports the quota and hints at private browsing', async () => {
  const normal = {
    storage: {
      estimate: async () => ({ quota: 10 * GIB }),
      getDirectory: async () => ({}),
    },
  };
  assert.deepEqual(await storageFacts(normal), {
    storage_quota_mb: 10240,
    private_hint: false,
  });
  // Safari 17+ and Firefox private windows refuse the private file system.
  const privateSafari = {
    storage: {
      estimate: async () => ({ quota: 1000 * 1024 ** 2 }),
      getDirectory: () => Promise.reject(new Error('unknown transient reason')),
    },
  };
  assert.deepEqual(await storageFacts(privateSafari), {
    storage_quota_mb: 1000,
    private_hint: true,
  });
  // Without the private file system there is nothing to tell by.
  const older = { storage: { estimate: async () => ({ quota: 1.5 * GIB }) } };
  assert.deepEqual(await storageFacts(older), {
    storage_quota_mb: 1536,
    private_hint: false,
  });
});

test('storageFacts is empty without the storage API, and survives a refusal', async () => {
  assert.deepEqual(await storageFacts({}), {});
  assert.deepEqual(
    await storageFacts({ storage: { estimate: () => Promise.reject(new Error('no')) } }),
    {}
  );
  assert.deepEqual(
    await storageFacts(
      {
        storage: {
          estimate: () => new Promise(() => {}),
          getDirectory: () => new Promise(() => {}),
        },
      },
      30
    ),
    {}
  );
});

test('mediaFacts counts devices by kind without asking for permission', async () => {
  const devices = [
    { kind: 'videoinput', label: '' },
    { kind: 'audioinput', label: '' },
    { kind: 'audioinput', label: '' },
    { kind: 'audiooutput', label: '' },
  ];
  assert.deepEqual(
    await mediaFacts({ mediaDevices: { enumerateDevices: async () => devices } }),
    {
      media_cams: 1,
      media_mics: 2,
      media_speakers: 1,
    }
  );
  assert.deepEqual(await mediaFacts({}), {});
  assert.deepEqual(
    await mediaFacts({
      mediaDevices: { enumerateDevices: () => Promise.reject(new Error('NotAllowed')) },
    }),
    {}
  );
});

/** A document whose bait ends up `offsetHeight` tall, or detached. */
function baitDocument(offsetHeight: number, detach = false) {
  const log: string[] = [];
  const bait = {
    className: '',
    style: { cssText: '' },
    offsetHeight,
    isConnected: true,
    remove: () => void log.push('removed'),
  };
  return {
    log,
    bait,
    doc: {
      body: {
        appendChild: (el: typeof bait) => {
          log.push(`appended ${el.className}`);
          if (detach) el.isConnected = false;
          return el;
        },
      },
      createElement: () => bait,
    },
  };
}

test('adblockFact sees a blocker hide or remove the bait, and always cleans up', async () => {
  const frame = async () => {};
  const shown = baitDocument(1);
  assert.deepEqual(await adblockFact(shown.doc, frame), { adblock: false });
  assert.match(shown.log[0], /adsbox/);
  assert.equal(shown.log.at(-1), 'removed');
  const hidden = baitDocument(0);
  assert.deepEqual(await adblockFact(hidden.doc, frame), { adblock: true });
  assert.equal(hidden.log.at(-1), 'removed');
  const removed = baitDocument(1, true);
  assert.deepEqual(await adblockFact(removed.doc, frame), { adblock: true });
});

test('adblockFact is empty without a body, and when no frame comes', async () => {
  const bodyless = baitDocument(1);
  assert.deepEqual(
    await adblockFact({ ...bodyless.doc, body: null }, async () => {}),
    {}
  );
  assert.deepEqual(bodyless.log, []);
  const stalled = baitDocument(1);
  assert.deepEqual(await adblockFact(stalled.doc, () => new Promise(() => {}), 30), {});
  assert.equal(stalled.log.at(-1), 'removed');
});

// Candidate lines as Chrome and Safari hand them to onicecandidate.
const HOST_MDNS =
  'candidate:1966762133 1 udp 2122260223 6c2e5b2f-1b8d-4b5e-9d6e-2f1a3b4c5d6e.local 61271 typ host generation 0 ufrag Yq9P network-id 1 network-cost 10';
const HOST_IP =
  'candidate:842163049 1 udp 2122194687 192.168.1.20 54400 typ host generation 0';
const SRFLX_V4 =
  'candidate:3098175849 1 udp 1686052607 203.0.113.7 61271 typ srflx raddr 0.0.0.0 rport 0 generation 0 ufrag Yq9P network-id 1 network-cost 10';
const SRFLX_V4_AGAIN =
  'candidate:3098175850 1 udp 1686052607 203.0.113.7 49152 typ srflx raddr 0.0.0.0 rport 0 generation 0';
const SRFLX_V6 =
  'candidate:1 1 udp 1685987071 2001:DB8:85a3::8a2e:370:7334 50123 typ srflx raddr :: rport 0 generation 0';
const RELAY =
  'candidate:2 1 udp 41885439 198.51.100.9 3478 typ relay raddr 203.0.113.7 rport 61271 generation 0';

test('srflxAddresses keeps the public addresses STUN saw, once each, sorted', () => {
  assert.deepEqual(
    srflxAddresses([
      HOST_MDNS,
      HOST_IP,
      SRFLX_V4,
      `a=${SRFLX_V4_AGAIN}`,
      SRFLX_V6,
      RELAY,
      '',
    ]),
    ['2001:db8:85a3::8a2e:370:7334', '203.0.113.7']
  );
  assert.deepEqual(srflxAddresses([HOST_MDNS, HOST_IP, RELAY]), []);
  assert.deepEqual(
    srflxAddresses([
      'candidate:1 1 udp 1 not-an-address 1 typ srflx raddr 0.0.0.0 rport 0',
    ]),
    []
  );
});

type IceEvent = { candidate: { candidate: string } | null };

/** A peer connection that hands out `lines`, then (unless `hang`) the end of gathering. */
function fakePeer(lines: string[], hang = false) {
  const made: { config: unknown; closed: boolean; channels: string[] }[] = [];
  class Peer {
    listeners: ((e: IceEvent) => void)[] = [];
    state = { config: undefined as unknown, closed: false, channels: [] as string[] };
    constructor(config: unknown) {
      this.state.config = config;
      made.push(this.state);
    }
    addEventListener(type: 'icecandidate', listener: (e: IceEvent) => void) {
      this.listeners.push(listener);
    }
    createDataChannel(label: string) {
      this.state.channels.push(label);
    }
    async setLocalDescription() {
      // Candidates arrive after the call returns, as in a browser.
      queueMicrotask(() => {
        const emit = (e: IceEvent) => this.listeners.forEach((listener) => listener(e));
        for (const line of lines) emit({ candidate: { candidate: line } });
        if (!hang) emit({ candidate: null });
      });
    }
    close() {
      this.state.closed = true;
    }
  }
  return { made, Peer };
}

test('webrtcFacts returns the addresses STUN saw and closes the connection', async () => {
  const { made, Peer } = fakePeer([HOST_MDNS, SRFLX_V4, SRFLX_V6, SRFLX_V4_AGAIN]);
  assert.deepEqual(await webrtcFacts({ RTCPeerConnection: Peer }), {
    webrtc_ips: '2001:db8:85a3::8a2e:370:7334, 203.0.113.7',
  });
  assert.equal(made.length, 1);
  assert.deepEqual(made[0].config, {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun.cloudflare.com:3478' },
    ],
  });
  assert.equal(made[0].channels.length, 1);
  assert.equal(made[0].closed, true);
});

test('webrtcFacts stops gathering at its limit and keeps what it saw', async () => {
  const { made, Peer } = fakePeer([SRFLX_V4], true);
  const started = Date.now();
  assert.deepEqual(await webrtcFacts({ RTCPeerConnection: Peer }, 40), {
    webrtc_ips: '203.0.113.7',
  });
  assert.ok(Date.now() - started < 400);
  assert.equal(made[0].closed, true);
});

test('webrtcFacts is empty without WebRTC, without STUN answers, or when it throws', async () => {
  assert.deepEqual(await webrtcFacts({}), {});
  assert.deepEqual(
    await webrtcFacts({ RTCPeerConnection: fakePeer([HOST_MDNS]).Peer }),
    {}
  );
  const { made, Peer } = fakePeer([]);
  class Refusing extends Peer {
    constructor(config: unknown) {
      super(config);
      throw new Error('disabled by policy');
    }
  }
  assert.deepEqual(await webrtcFacts({ RTCPeerConnection: Refusing }), {});
  class FailingOffer extends Peer {
    async setLocalDescription(): Promise<void> {
      throw new Error('no');
    }
  }
  assert.deepEqual(await webrtcFacts({ RTCPeerConnection: FailingOffer }), {});
  assert.equal(made[1].closed, true);
});

test('fingerprintFacts is empty when the library fails to load or answer', async () => {
  assert.deepEqual(
    await fingerprintFacts(() => Promise.reject(new Error('chunk failed'))),
    {}
  );
  assert.deepEqual(
    await fingerprintFacts(() => {
      throw new Error('no window');
    }),
    {}
  );
  assert.deepEqual(
    await fingerprintFacts(
      async () => ({ visitorId: 7 }) as unknown as typeof fingerprint
    ),
    {}
  );
});
