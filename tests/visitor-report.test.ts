// Covers lib/visitor-report.ts: what the page script tells /api/seen. Each
// level (stayed, clicked) is sent once per browser, only when it rises; the
// hello with the WebRTC addresses goes once per page load, and every later
// report carries the same addresses; reports go one at a time, so the server
// hears them in order; which page events count as which level; and staying
// counts only time the page was actually visible.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  afterVisible,
  createReporter,
  watchEvents,
  type Level,
  type ReportStorage,
} from '@/lib/visitor-report';

type MemoryStorage = ReportStorage & { items: Map<string, string> };

/** localStorage as a map; `broken` throws the way a blocked storage does. */
function memoryStorage(
  initial: Record<string, string> = {},
  broken = false
): MemoryStorage {
  const items = new Map(Object.entries(initial));
  return {
    items,
    getItem(key: string) {
      if (broken) throw new DOMException('denied', 'SecurityError');
      return items.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      if (broken) throw new DOMException('denied', 'SecurityError');
      items.set(key, value);
    },
  };
}

/** A reporter whose every send is answered at once. */
function reporter(storage: MemoryStorage | null) {
  const sent: unknown[] = [];
  const r = createReporter({
    send: async (body) => void sent.push(JSON.parse(body)),
    storage,
  });
  return { r, sent };
}

/** Lets every answered send settle, and the report waiting behind it go. */
const answered = () => new Promise<void>((resolve) => setImmediate(resolve));

test('each level is sent once, only when it rises, and kept for the next page load', async () => {
  const storage = memoryStorage();
  const { r, sent } = reporter(storage);
  r.note('s');
  r.note('s');
  r.note('c');
  r.note('s');
  r.note('c');
  await answered();
  assert.deepEqual(sent, [{ did: 's' }, { did: 'c' }]);
  assert.equal(storage.items.get('vd'), 'c');

  const next = reporter(storage);
  next.r.note('s');
  next.r.note('c');
  await answered();
  assert.deepEqual(next.sent, []);
});

test('a click first leaves staying nothing to add', async () => {
  const { r, sent } = reporter(memoryStorage());
  r.note('c');
  r.note('s');
  await answered();
  assert.deepEqual(sent, [{ did: 'c' }]);
});

test('the hello goes once a page load, with the addresses and the level already known', async () => {
  const { r, sent } = reporter(memoryStorage({ vd: 's' }));
  r.hello(['1.1.1.1', '2001:db8::1']);
  r.hello(['1.1.1.2']);
  await answered();
  assert.deepEqual(sent, [{ ips: ['1.1.1.1', '2001:db8::1'], did: 's' }]);
});

test('a hello without addresses or a level is still sent: it labels the visit', () => {
  const { r, sent } = reporter(memoryStorage());
  r.hello([]);
  assert.deepEqual(sent, [{}]);
});

test('the hello carries at most four addresses, what the server accepts', () => {
  const { r, sent } = reporter(null);
  r.hello(['1.1.1.1', '1.1.1.2', '1.1.1.3', '1.1.1.4', '1.1.1.5']);
  assert.deepEqual(sent, [{ ips: ['1.1.1.1', '1.1.1.2', '1.1.1.3', '1.1.1.4'] }]);
});

test('a level after the hello carries its addresses, so the network behind a VPN stays', async () => {
  const { r, sent } = reporter(memoryStorage());
  r.note('s');
  await answered();
  r.hello(['192.168.1.2', '1.1.1.70']);
  await answered();
  r.note('c');
  await answered();
  assert.deepEqual(sent, [
    { did: 's' },
    { ips: ['192.168.1.2', '1.1.1.70'], did: 's' },
    { ips: ['192.168.1.2', '1.1.1.70'], did: 'c' },
  ]);
});

test('a stored value that is no level is ignored', () => {
  const { r, sent } = reporter(memoryStorage({ vd: 'x' }));
  r.note('s');
  assert.deepEqual(sent, [{ did: 's' }]);
});

test('without storage, or with storage blocked, levels still go once per page load', async () => {
  for (const storage of [null, memoryStorage({}, true)]) {
    const { r, sent } = reporter(storage);
    r.note('s');
    r.note('s');
    r.hello([]);
    await answered();
    assert.deepEqual(sent, [{ did: 's' }, { did: 's' }]);
  }
});

test('one report at a time: the next waits for the last to be answered, even a failed one', async () => {
  const calls: { body: unknown; answer: PromiseWithResolvers<void> }[] = [];
  const r = createReporter({
    send: (body) => {
      const answer = Promise.withResolvers<void>();
      calls.push({ body: JSON.parse(body), answer });
      return answer.promise;
    },
    storage: memoryStorage(),
  });
  r.note('s');
  r.hello(['1.1.1.70']);
  r.note('c');
  await answered();
  assert.deepEqual(
    calls.map((c) => c.body),
    [{ did: 's' }]
  );
  // What waited goes as one report, with all that is known by then.
  calls[0].answer.reject(new TypeError('Failed to fetch'));
  await answered();
  assert.deepEqual(
    calls.map((c) => c.body),
    [{ did: 's' }, { ips: ['1.1.1.70'], did: 'c' }]
  );
  calls[1].answer.resolve();
  await answered();
  assert.equal(calls.length, 2);
});

// --- which page events count ------------------------------------------------------

/** watchEvents over a reporter that records each level noted. */
function watching() {
  const noted: Level[] = [];
  const seen = watchEvents({ note: (level) => void noted.push(level) });
  return { seen, noted };
}

test('a click counts as clicking, a second page view and a restored id as staying', () => {
  const { seen, noted } = watching();
  seen('$autocapture');
  assert.deepEqual(noted, ['c']);
  const restored = watching();
  restored.seen('vid_restored');
  assert.deepEqual(restored.noted, ['s']);
});

test('only the second page view of a load counts as staying', () => {
  const { seen, noted } = watching();
  seen('$pageview');
  assert.deepEqual(noted, []);
  seen('$pageview');
  assert.deepEqual(noted, ['s']);
  seen('$pageview');
  assert.deepEqual(noted, ['s']);
});

test('other events count for nothing, and leaving a page is no second view', () => {
  const { seen, noted } = watching();
  for (const event of [
    '$pageleave',
    '$rageclick',
    '$web_vitals',
    'visitor_network',
    '$pageview',
  ]) {
    seen(event);
  }
  assert.deepEqual(noted, []);
});

// --- visible time ------------------------------------------------------------------

/** A document whose visibility the test switches. */
function page(visible: boolean) {
  const listeners = new Set<() => void>();
  const doc = {
    visibilityState: visible ? 'visible' : 'hidden',
    addEventListener: (_type: 'visibilitychange', fn: () => void) =>
      void listeners.add(fn),
    removeEventListener: (_type: 'visibilitychange', fn: () => void) =>
      void listeners.delete(fn),
  };
  const show = (on: boolean) => {
    doc.visibilityState = on ? 'visible' : 'hidden';
    for (const fn of [...listeners]) fn();
  };
  return { doc, show, listeners };
}

function clock(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  return (ms: number) => t.mock.timers.tick(ms);
}

test('runs once after the time asked of a page that stays visible', (t) => {
  const tick = clock(t);
  const { doc, listeners } = page(true);
  let runs = 0;
  afterVisible(doc, 30_000, () => runs++);
  tick(29_999);
  assert.equal(runs, 0);
  tick(1);
  assert.equal(runs, 1);
  tick(60_000);
  assert.equal(runs, 1);
  assert.equal(listeners.size, 0);
});

test('time in a background tab does not count', (t) => {
  const tick = clock(t);
  const { doc, show } = page(true);
  let runs = 0;
  afterVisible(doc, 30_000, () => runs++);
  tick(20_000);
  show(false);
  tick(120_000);
  assert.equal(runs, 0);
  show(true);
  show(true);
  tick(9_999);
  assert.equal(runs, 0);
  tick(1);
  assert.equal(runs, 1);
});

test('a page opened in the background starts counting when shown', (t) => {
  const tick = clock(t);
  const { doc, show } = page(false);
  let runs = 0;
  afterVisible(doc, 30_000, () => runs++);
  tick(60_000);
  assert.equal(runs, 0);
  show(true);
  tick(30_000);
  assert.equal(runs, 1);
});
