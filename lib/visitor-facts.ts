// Device facts the site's page script (instrumentation-client.ts) stores on a
// visitor's PostHog person: what the browser hands over without a prompt, a
// FingerprintJS browser fingerprint, and the public addresses WebRTC's STUN
// servers see. No GPS, no permission prompt. No posthog import, and every
// browser object (or loader) is passed in, so tests run without a browser.

/** Person properties, named as the analytics page reads them. */
export type Facts = Record<string, string | number | boolean>;

export type WindowLike = {
  navigator: {
    deviceMemory?: number;
    hardwareConcurrency?: number;
    maxTouchPoints?: number;
    languages?: readonly string[];
    connection?: {
      effectiveType?: string;
      downlink?: number;
      rtt?: number;
      saveData?: boolean;
    };
    userAgent?: string;
    webdriver?: boolean;
    pdfViewerEnabled?: boolean;
  };
  devicePixelRatio?: number;
  screen?: { colorDepth?: number };
  matchMedia?: (query: string) => { matches: boolean };
  Intl?: { DateTimeFormat: typeof Intl.DateTimeFormat };
};

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const text = (v: unknown): v is string => typeof v === 'string' && v !== '';

/**
 * `run()`'s result, or `fallback` when it throws, rejects or takes longer
 * than `ms`. Browser APIs here can hang (a background tab gets no animation
 * frame, a busy disk stalls storage); the page never waits on them for long.
 */
export async function bounded<T, F>(
  run: () => Promise<T> | T,
  ms: number,
  fallback: F
): Promise<T | F> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  // `new Promise`, not Promise.withResolvers: this runs in Safari before 17.4.
  const late = new Promise<F>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  try {
    return await Promise.race([Promise.resolve().then(run), late]);
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Hardware, languages, connection, display preferences and pointer; absent
 * ones omitted. A media feature the browser does not know matches none of
 * its values, so it is left out rather than read as "no preference".
 */
export function basicFacts(win: WindowLike): Facts {
  const nav = win.navigator;
  const out: Facts = {};
  if (num(nav.deviceMemory)) out.device_memory_gb = nav.deviceMemory;
  if (num(nav.hardwareConcurrency)) out.device_cores = nav.hardwareConcurrency;
  if (num(nav.maxTouchPoints)) out.device_touch_points = nav.maxTouchPoints;
  const languages = (nav.languages ?? []).filter(text).slice(0, 5);
  if (languages.length) out.languages = languages.join(', ');
  const conn = nav.connection;
  if (text(conn?.effectiveType)) out.connection = conn.effectiveType;
  if (num(conn?.downlink)) out.connection_downlink = conn.downlink;
  if (num(conn?.rtt)) out.connection_rtt = conn.rtt;
  if (typeof conn?.saveData === 'boolean') out.save_data = conn.saveData;
  if (num(win.devicePixelRatio)) {
    out.device_pixel_ratio = Math.round(win.devicePixelRatio * 100) / 100;
  }
  if (num(win.screen?.colorDepth)) out.device_color_depth = win.screen.colorDepth;
  if (typeof win.matchMedia === 'function') {
    out.prefers_dark = win.matchMedia('(prefers-color-scheme: dark)').matches;
    out.prefers_reduced_motion = win.matchMedia(
      '(prefers-reduced-motion: reduce)'
    ).matches;
    const media = win.matchMedia;
    const first = (feature: string, values: string[]) =>
      values.find((value) => media.call(win, `(${feature}: ${value})`).matches);
    const contrast = first('prefers-contrast', [
      'no-preference',
      'more',
      'less',
      'custom',
    ]);
    if (contrast) out.prefers_contrast = contrast;
    const forced = first('forced-colors', ['none', 'active']);
    if (forced) out.prefers_forced_colors = forced === 'active';
    const data = first('prefers-reduced-data', ['no-preference', 'reduce']);
    if (data) out.prefers_reduced_data = data === 'reduce';
    const pointer = first('pointer', ['fine', 'coarse', 'none']);
    if (pointer) out.pointer = pointer;
  }
  return out;
}

// First match wins: Instagram's and TikTok's Android web views also carry
// `; wv)`, and Messenger shares Facebook's tokens.
const IN_APP: [string, RegExp][] = [
  ['instagram', /\bInstagram\b/],
  ['facebook', /FBAN|FBAV|FB_IAB/],
  ['linkedin', /LinkedInApp/],
  ['twitter', /Twitter for |TwitterAndroid/],
  ['snapchat', /Snapchat/],
  ['tiktok', /musical_ly|BytedanceWebview|TikTok/],
  ['line', /\bLine\//],
  ['wechat', /MicroMessenger/],
  ['telegram', /Telegram/],
  ['google app', /\bGSA\//],
  ['android webview', /; wv\)/],
];

/** The app whose built-in browser sent `ua` (a link tapped inside it), else null. */
export function inAppBrowser(ua: string): string | null {
  return IN_APP.find(([, pattern]) => pattern.test(ua))?.[0] ?? null;
}

/**
 * Clock and number format, the device's time zone (an IANA name such as
 * `Asia/Kolkata`), automation flag, built-in PDF viewer and the app a link was
 * opened in; absent ones omitted.
 */
export function moreFacts(win: WindowLike): Facts {
  const nav = win.navigator;
  const out: Facts = {};
  try {
    // An hour option, or hourCycle is not resolved.
    const options = new win.Intl!.DateTimeFormat(undefined, {
      hour: 'numeric',
    }).resolvedOptions();
    if (text(options.locale)) out.intl_locale = options.locale;
    if (text(options.calendar)) out.intl_calendar = options.calendar;
    if (text(options.numberingSystem)) out.intl_numbering = options.numberingSystem;
    if (text(options.hourCycle)) out.intl_hour_cycle = options.hourCycle;
    if (text(options.timeZone)) out.intl_zone = options.timeZone;
  } catch {
    // No Intl, or a locale it refuses: the clock facts are left out.
  }
  if (typeof nav.webdriver === 'boolean') out.webdriver = nav.webdriver;
  if (typeof nav.pdfViewerEnabled === 'boolean') out.pdf_viewer = nav.pdfViewerEnabled;
  const app = text(nav.userAgent) ? inAppBrowser(nav.userAgent) : null;
  if (app) out.in_app = app;
  return out;
}

const ARRIVAL_MAX = 300;

/**
 * Where the visit came from: the referrer (`$direct` without one) and the
 * `utm_*` tags of the address (`none` without any). Sent as first-touch
 * person properties, so a person keeps those of their first visit.
 */
export function arrivalFacts(
  referrer: string,
  search: string
): { arrival_ref: string; arrival_utm: string } {
  const utm = [...new URLSearchParams(search)]
    .filter(([name]) => name.startsWith('utm_'))
    .map(([name, value]) => `${name}=${value}`)
    .join(', ')
    .slice(0, ARRIVAL_MAX);
  return {
    arrival_ref: referrer ? referrer.slice(0, ARRIVAL_MAX) : '$direct',
    arrival_utm: utm || 'none',
  };
}

const LAYOUT_KEYS = ['KeyQ', 'KeyW', 'KeyY', 'KeyZ', 'KeyA', 'KeyM'];

/**
 * A keyboard layout's name from the characters six physical keys type:
 * `qwerty`, `qwertz`, `azerty`, `dvorak`, `colemak`, else those six
 * characters as they are (a Russian keyboard reads `йцняфь`). Null when the
 * map holds none of them.
 */
export function keyboardLayout(get: (code: string) => string | undefined): string | null {
  const [q, w, y] = LAYOUT_KEYS.map(get);
  if (q === 'a' && w === 'z') return 'azerty';
  if (q === "'" && w === ',') return 'dvorak';
  if (q === 'q' && w === 'w') {
    if (y === 'y') return 'qwerty';
    if (y === 'z') return 'qwertz';
    if (y === 'j') return 'colemak';
  }
  return LAYOUT_KEYS.map((code) => get(code) ?? '').join('') || null;
}

type NavigatorWithKeyboard = {
  keyboard?: {
    getLayoutMap(): Promise<{ get(code: string): string | undefined }>;
  };
};

/** The keyboard layout (Chromium only), as `kbd_layout`; `{}` without one. */
export async function keyboardFact(nav: object, ms = 500): Promise<Facts> {
  // Not in TypeScript's DOM types, hence `object` and this cast.
  const map = await bounded(
    () => (nav as NavigatorWithKeyboard).keyboard?.getLayoutMap(),
    ms,
    undefined
  );
  try {
    const layout = map ? keyboardLayout((code) => map.get(code)) : null;
    return layout ? { kbd_layout: layout } : {};
  } catch {
    return {};
  }
}

type NavigatorWithStorage = {
  storage?: {
    estimate?(): Promise<{ quota?: number }>;
    getDirectory?(): Promise<unknown>;
  };
};

const MIB = 1024 * 1024;

/**
 * The storage quota in MB, and `private_hint`, a guess that this is a private
 * window: Safari 17+ and Firefox refuse the origin-private file system
 * (`navigator.storage.getDirectory()`) there, the heuristic detectIncognito
 * uses. Chrome's incognito is not told apart: an off-the-record Chrome profile
 * reported the same 10240 MB as a normal one (Chrome on macOS, 19 Dec 2026),
 * so the older quota rule no longer works. `{}` without a quota.
 */
export async function storageFacts(nav: object, ms = 500): Promise<Facts> {
  const { storage } = nav as NavigatorWithStorage;
  if (typeof storage?.estimate !== 'function') return {};
  const [estimate, refused] = await Promise.all([
    bounded(() => storage.estimate!(), ms, null),
    typeof storage.getDirectory === 'function'
      ? bounded(
          () =>
            storage.getDirectory!().then(
              () => false,
              () => true
            ),
          ms,
          false
        )
      : false,
  ]);
  const quota = estimate?.quota;
  if (!num(quota)) return {};
  return { storage_quota_mb: Math.round(quota / MIB), private_hint: refused };
}

type NavigatorWithMedia = {
  mediaDevices?: { enumerateDevices?(): Promise<readonly { kind: string }[]> };
};

/**
 * How many cameras, microphones and speakers the browser lists. Without the
 * permission (never asked here) browsers list at most one of each kind, and
 * Safari may list none, so these say "has one" more than how many.
 */
export async function mediaFacts(nav: object, ms = 500): Promise<Facts> {
  const { mediaDevices } = nav as NavigatorWithMedia;
  if (typeof mediaDevices?.enumerateDevices !== 'function') return {};
  const devices = await bounded(() => mediaDevices.enumerateDevices!(), ms, null);
  if (!Array.isArray(devices)) return {};
  const count = (kind: string) => devices.filter((d) => d.kind === kind).length;
  return {
    media_cams: count('videoinput'),
    media_mics: count('audioinput'),
    media_speakers: count('audiooutput'),
  };
}

type Bait = {
  className: string;
  style: { cssText: string };
  offsetHeight: number;
  isConnected: boolean;
  remove(): void;
};

const NO_FRAME = Symbol('no frame');

/**
 * Whether an ad blocker runs: a bait element with ad class names is put off
 * screen for one animation frame; a blocker's element-hiding rules give it no
 * height, or remove it. Always taken out again. `{}` without a body or when
 * no frame comes within `ms` (a background tab).
 */
export async function adblockFact<E extends Bait>(
  doc: {
    body: { appendChild(el: NoInfer<E>): unknown } | null;
    createElement(tag: 'div'): E;
  },
  nextFrame: () => Promise<void>,
  ms = 500
): Promise<Facts> {
  if (!doc.body) return {};
  let bait: E | undefined;
  try {
    bait = doc.createElement('div');
    bait.className = 'adsbox ad-banner textads banner-ads pub_300x250';
    bait.style.cssText =
      'position:absolute;left:-10000px;top:-10000px;width:1px;height:1px';
    doc.body.appendChild(bait);
    if ((await bounded(nextFrame, ms, NO_FRAME)) === NO_FRAME) return {};
    return { adblock: !bait.isConnected || bait.offsetHeight === 0 };
  } catch {
    return {};
  } finally {
    bait?.remove();
  }
}

const IPV6 = /^[0-9a-f]*:[0-9a-f:.]*$/;

const isIPv4 = (address: string) => {
  const parts = address.split('.');
  return parts.length === 4 && parts.every((part) => /^\d{1,3}$/.test(part));
};

/**
 * The public addresses in ICE candidate lines: the `srflx` ones, which a STUN
 * server saw, lowercased, once each, sorted. Host candidates (local or mDNS
 * `.local` names) and relay candidates are ignored.
 */
export function srflxAddresses(candidates: string[]): string[] {
  const found = new Set<string>();
  for (const line of candidates) {
    // candidate:<foundation> <component> <protocol> <priority> <address> <port> typ <type> …
    const parts = line.replace(/^a=/, '').trim().split(/\s+/);
    const typ = parts.indexOf('typ');
    if (typ < 0 || parts[typ + 1] !== 'srflx') continue;
    const address = parts[4]?.toLowerCase() ?? '';
    if (isIPv4(address) || IPV6.test(address)) found.add(address);
  }
  return [...found].sort();
}

type IceEvent = { candidate: { candidate: string } | null };

/** The part of RTCPeerConnection used here. */
export type PeerLike = {
  addEventListener(type: 'icecandidate', listener: (e: IceEvent) => void): void;
  createDataChannel(label: string): unknown;
  /** Without a description, the browser makes the offer itself. */
  setLocalDescription(): Promise<void>;
  close(): void;
};

const STUN = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

/**
 * The public addresses this device reaches the internet from, as two STUN
 * servers see them (`webrtc_ips`, comma-separated). Behind a VPN that leaves
 * WebRTC outside the tunnel, this is the real address. Gathers for at most
 * `ms`, then closes the connection. No media, so no prompt. `{}` without
 * WebRTC or without an answer.
 */
export async function webrtcFacts(
  win: {
    RTCPeerConnection?: new (config: { iceServers: { urls: string }[] }) => PeerLike;
  },
  ms = 2000
): Promise<Facts> {
  const Peer = win.RTCPeerConnection;
  if (typeof Peer !== 'function') return {};
  let peer: PeerLike | undefined;
  const lines: string[] = [];
  try {
    const pc = new Peer({ iceServers: STUN });
    peer = pc;
    await bounded(
      async () => {
        const gathered = new Promise<void>((resolve) => {
          pc.addEventListener('icecandidate', (e) => {
            if (e.candidate) lines.push(e.candidate.candidate);
            else resolve();
          });
        });
        // A data channel gives the offer something to negotiate, so ICE gathers.
        pc.createDataChannel('v');
        await pc.setLocalDescription();
        await gathered;
      },
      ms,
      undefined
    );
    const ips = srflxAddresses(lines);
    return ips.length ? { webrtc_ips: ips.join(', ') } : {};
  } catch {
    return {};
  } finally {
    peer?.close();
  }
}

type HighEntropy = {
  model?: string;
  platformVersion?: string;
  architecture?: string;
  bitness?: string;
  formFactors?: readonly string[];
};

type NavigatorWithHints = {
  userAgentData?: { getHighEntropyValues(hints: string[]): Promise<HighEntropy> };
};

/**
 * User-Agent Client Hints (Chromium only): phone model, OS version, CPU
 * architecture, form factor. `{}` when the API is missing or refuses.
 */
export async function hintFacts(nav: object): Promise<Facts> {
  try {
    // Not in TypeScript's DOM types yet, hence `object` and this cast.
    const hints = await (nav as NavigatorWithHints).userAgentData?.getHighEntropyValues([
      'model',
      'platformVersion',
      'architecture',
      'bitness',
      'formFactors',
    ]);
    if (!hints) return {};
    const out: Facts = {};
    if (text(hints.model)) out.device_model = hints.model;
    if (text(hints.platformVersion)) out.device_platform_version = hints.platformVersion;
    const arch = [hints.architecture, hints.bitness].filter(text).join(' ');
    if (arch) out.device_arch = arch;
    const form = (hints.formFactors ?? []).filter(text).join(', ');
    if (form) out.device_form = form;
    return out;
  } catch {
    return {};
  }
}

type WebGLLike = {
  RENDERER: number;
  getExtension(name: string): unknown;
  getParameter(pname: number): unknown;
};

export type DocumentLike = {
  createElement(tag: 'canvas'): { getContext(id: 'webgl'): WebGLLike | null };
};

/** The graphics chip's name from WebGL, capped at 120 characters; `{}` without WebGL. */
export function gpuFact(doc: DocumentLike): Facts {
  try {
    const gl = doc.createElement('canvas').getContext('webgl');
    if (!gl) return {};
    try {
      const info = gl.getExtension('WEBGL_debug_renderer_info') as {
        UNMASKED_RENDERER_WEBGL: number;
      } | null;
      const renderer = gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER);
      return text(renderer) ? { device_gpu: renderer.slice(0, 120) } : {};
    } finally {
      // Browsers cap live WebGL contexts; give this one back at once.
      (
        gl.getExtension('WEBGL_lose_context') as { loseContext(): void } | null
      )?.loseContext();
    }
  } catch {
    return {};
  }
}

/** The part of FingerprintJS's `agent.get()` answer read here. */
export type Fingerprint = {
  visitorId: string;
  confidence: { score: number };
  components: Record<string, { value: unknown } | { error: unknown }>;
};

const STRING_MAX = 200;

// Dynamic import, not static: the library (37 kB minified, 16 kB gzipped) must
// stay out of the first-load bundle.
// `monitoring: false` stops its occasional usage-statistics request.
async function loadFingerprint(): Promise<Fingerprint> {
  const { load } = await import('@fingerprintjs/fingerprintjs');
  const agent = await load({ monitoring: false });
  return agent.get();
}

/** First 8 hex characters of the SHA-256 of `value`'s JSON. */
async function shortHash(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(value) ?? 'null');
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest.slice(0, 4), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * The browser fingerprint as person properties: `fp_id`, `fp_confidence`
 * (2 decimals) and one `fp_<component>` per component that did not error.
 * Strings (cut at 200 characters) and finite numbers are kept as they are;
 * anything else becomes a short hash of its JSON. `{}` on any failure.
 */
export async function fingerprintFacts(
  load: () => Promise<Fingerprint> = loadFingerprint
): Promise<Record<string, string | number>> {
  try {
    const { visitorId, confidence, components } = await load();
    if (!text(visitorId) || !num(confidence.score)) return {};
    const out: Record<string, string | number> = {
      fp_id: visitorId,
      fp_confidence: Math.round(confidence.score * 100) / 100,
    };
    await Promise.all(
      Object.entries(components).map(async ([name, component]) => {
        if (!('value' in component)) return;
        const { value } = component;
        out[`fp_${name}`] =
          typeof value === 'string'
            ? value.slice(0, STRING_MAX)
            : num(value)
              ? value
              : await shortHash(value);
      })
    );
    return out;
  } catch {
    return {};
  }
}

export type StorageLike = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
};

/**
 * True when `value` differs from what `key` held, and stores it. posthog-js
 * dedupes person properties within one page load only, so without this every
 * page load would send them again. True without storing when storage is
 * missing or refuses (private modes, a full quota): sending twice is harmless.
 */
export function changedSince(
  storage: StorageLike | null,
  key: string,
  value: string
): boolean {
  if (!storage) return true;
  try {
    if (storage.getItem(key) === value) return false;
    storage.setItem(key, value);
  } catch {
    // Unreadable or unwritable storage: send anyway.
  }
  return true;
}
