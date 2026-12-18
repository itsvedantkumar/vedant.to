// Device facts the site's page script (instrumentation-client.ts) stores on a
// visitor's PostHog person: what the browser hands over without a prompt. No
// fingerprinting beyond that, no GPS. No posthog import, and every browser
// object is passed in, so tests run without a browser.

/** Person properties, named as the analytics page reads them. */
export type Facts = Record<string, string | number | boolean>;

export type WindowLike = {
  navigator: {
    deviceMemory?: number;
    hardwareConcurrency?: number;
    maxTouchPoints?: number;
    languages?: readonly string[];
    connection?: { effectiveType?: string; downlink?: number; saveData?: boolean };
  };
  devicePixelRatio?: number;
  screen?: { colorDepth?: number };
  matchMedia?: (query: string) => { matches: boolean };
};

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const text = (v: unknown): v is string => typeof v === 'string' && v !== '';

/** Hardware, languages, connection and display preferences; absent ones omitted. */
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
  }
  return out;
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
