// Covers lib/visitor-facts.ts: the device facts instrumentation-client.ts
// sends as person properties, and the memo that keeps it from resending them
// on every page load. Everything the browser would provide is faked here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { basicFacts, changedSince, gpuFact, hintFacts } from '@/lib/visitor-facts';

const fullWindow = {
  navigator: {
    deviceMemory: 8,
    hardwareConcurrency: 10,
    maxTouchPoints: 0,
    languages: ['en-IN', 'en', 'hi', 'fr', 'de', 'es', 'it'],
    connection: { effectiveType: '4g', downlink: 9.5, saveData: false },
  },
  devicePixelRatio: 2.6666667,
  screen: { colorDepth: 30 },
  matchMedia: (query: string) => ({
    matches: query === '(prefers-color-scheme: dark)',
  }),
};

test('basicFacts reads everything a full browser offers', () => {
  assert.deepEqual(basicFacts(fullWindow), {
    device_memory_gb: 8,
    device_cores: 10,
    device_touch_points: 0,
    languages: 'en-IN, en, hi, fr, de',
    connection: '4g',
    connection_downlink: 9.5,
    save_data: false,
    device_pixel_ratio: 2.67,
    device_color_depth: 30,
    prefers_dark: true,
    prefers_reduced_motion: false,
  });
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
  assert.equal(changedSince(null, 'ph-own', '1'), true);
  const throwing = {
    getItem: (): string | null => {
      throw new Error('denied');
    },
    setItem: () => {
      throw new Error('denied');
    },
  };
  assert.equal(changedSince(throwing, 'ph-own', '1'), true);
  assert.equal(changedSince(throwing, 'ph-own', '1'), true);
  const full = {
    getItem: () => null,
    setItem: () => {
      throw new Error('quota');
    },
  };
  assert.equal(changedSince(full, 'ph-own', '1'), true);
});
