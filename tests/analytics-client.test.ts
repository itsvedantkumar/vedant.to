// The analytics dashboard's browser-side logic, as the cards use it: which
// chart point a pointer picks and whether it still belongs to the chart's data,
// the chart's y axis, and the "right now" card's once-a-minute refresh.
import { afterEach, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
// Lets a refresh's fetch and JSON parsing finish; only intervals are mocked.
import { setImmediate as settle } from 'node:timers/promises';
import {
  chartScale,
  pickedOn,
  pointAt,
} from '@/components/dashboard/analytics/trend-math';
import {
  LIVE_URL,
  REFRESH_MS,
  pollLive,
  type LiveUpdate,
} from '@/components/dashboard/analytics/live-poll';
import type { LiveView } from '@/lib/dashboard/page-titles';

// --- the trend chart's point -----------------------------------------------------

test('pointAt: the nearest point to the pointer, clamped to the series', () => {
  // A 300 px chart at x 100 with 31 points: one point every 10 px.
  assert.equal(pointAt(100, 100, 300, 31), 0);
  assert.equal(pointAt(104, 100, 300, 31), 0);
  assert.equal(pointAt(106, 100, 300, 31), 1);
  assert.equal(pointAt(400, 100, 300, 31), 30);
  assert.equal(pointAt(50, 100, 300, 31), 0, 'left of the chart');
  assert.equal(pointAt(900, 100, 300, 31), 30, 'right of the chart');
  assert.equal(pointAt(250, 100, 300, 1), 0, 'one point');
  assert.equal(pointAt(250, 100, 300, 0), null, 'no points');
  assert.equal(pointAt(250, 100, 0, 31), null, 'a chart not laid out yet');
});

test('pickedOn: a point picked on 30 days is no point once the chart shows 7 days', () => {
  const thirtyDays = Array.from({ length: 31 }, (_, i) => `Nov ${i}`);
  const sevenDays = Array.from({ length: 8 }, (_, i) => `Dec ${i}`);
  const picked = { labels: thirtyDays, at: pointAt(390, 100, 300, 31) ?? -1 };
  assert.equal(picked.at, 29);
  assert.equal(pickedOn(picked, thirtyDays), 29);
  assert.equal(pickedOn(picked, sevenDays), null);
  // The same range fetched again is new data too, even with equal labels.
  assert.equal(pickedOn(picked, [...thirtyDays]), null);
  assert.equal(pickedOn(null, thirtyDays), null);
});

test('chartScale: counts top out at 4 × a round step, ticks top down', () => {
  const ticks = (peak: number) => chartScale('views', peak).ticks;
  assert.deepEqual(ticks(0), ['4', '3', '2', '1', '0']);
  assert.deepEqual(ticks(9), ['20', '15', '10', '5', '0']);
  assert.deepEqual(ticks(10), ['20', '15', '10', '5', '0']);
  assert.deepEqual(ticks(81), ['100', '75', '50', '25', '0']);
  assert.deepEqual(ticks(1700), ['2,000', '1,500', '1,000', '500', '0']);
  assert.equal(chartScale('visitors', 37).top, 40);
});

test('chartScale: time per visit runs in whole minutes once the peak passes a minute', () => {
  // Was 6m 40s · 5m 00s · 3m 20s · 1m 40s · 0s.
  assert.deepEqual(chartScale('seconds', 380), {
    top: 480,
    ticks: ['8m', '6m', '4m', '2m', '0s'],
  });
  assert.deepEqual(chartScale('seconds', 108), {
    top: 240,
    ticks: ['4m', '3m', '2m', '1m', '0s'],
  });
  assert.deepEqual(chartScale('seconds', 48), {
    top: 80,
    ticks: ['1m 20s', '1m', '40s', '20s', '0s'],
  });
  assert.deepEqual(chartScale('seconds', 60).ticks, ['1m 20s', '1m', '40s', '20s', '0s']);
});

// --- the "right now" refresh -------------------------------------------------------

const VIEW: LiveView = {
  people: 2,
  perMinute: Array.from({ length: 30 }, (_, i) => (i === 29 ? 2 : 0)),
  pages: [{ label: 'Hello there', people: 2 }],
};

/** A browser tab as the poller sees it: its visibility, its fetch, and what the card was told. */
function tab(answer: () => Response | Promise<Response>, mine = false) {
  const state = {
    visible: true,
    asked: [] as { url: string; init: RequestInit | undefined }[],
    updates: [] as LiveUpdate[],
    listeners: new Set<() => void>(),
  };
  const stop = pollLive({
    mine,
    fetch: async (url, init) => {
      state.asked.push({ url: String(url), init });
      return answer();
    },
    isVisible: () => state.visible,
    watchVisibility: (listener) => {
      state.listeners.add(listener);
      return () => state.listeners.delete(listener);
    },
    onUpdate: (update) => state.updates.push(update),
  });
  const show = (visible: boolean) => {
    state.visible = visible;
    for (const listener of state.listeners) listener();
  };
  return { state, stop, show };
}

beforeEach(() => mock.timers.enable({ apis: ['setInterval'] }));
afterEach(() => mock.timers.reset());

test('pollLive: nothing on mount, one request a minute after', async () => {
  const { state, stop } = tab(() => Response.json(VIEW));
  await settle();
  assert.equal(state.asked.length, 0);
  mock.timers.tick(REFRESH_MS - 1);
  await settle();
  assert.equal(state.asked.length, 0);
  mock.timers.tick(1);
  await settle();
  assert.deepEqual(state.asked, [{ url: LIVE_URL, init: { cache: 'no-store' } }]);
  assert.deepEqual(state.updates, [{ stale: false, view: VIEW }]);
  mock.timers.tick(REFRESH_MS);
  await settle();
  assert.equal(state.asked.length, 2);
  stop();
});

test('pollLive: with mine included, it asks for the count that includes them', async () => {
  const { state, stop } = tab(() => Response.json(VIEW), true);
  mock.timers.tick(REFRESH_MS);
  await settle();
  assert.deepEqual(state.asked, [
    { url: `${LIVE_URL}?me=1`, init: { cache: 'no-store' } },
  ]);
  stop();
});

test('pollLive: a hidden tab asks nothing; coming back asks once', async () => {
  const { state, stop, show } = tab(() => Response.json(VIEW));
  show(false);
  mock.timers.tick(3 * REFRESH_MS);
  await settle();
  assert.equal(state.asked.length, 0);
  show(true);
  await settle();
  assert.equal(state.asked.length, 1);
  stop();
});

test('pollLive: a failed answer keeps the numbers and says so; the next success clears it', async () => {
  const answers = [
    () => Response.json(VIEW),
    () => Response.json({ error: 'PostHog did not answer' }, { status: 502 }),
    // A signed-out session gets the sign-in page, a 200 that is not JSON.
    () => new Response('<!doctype html><title>sign in</title>', { status: 200 }),
    () => Response.json({ ...VIEW, people: 3 }),
  ];
  let next = 0;
  const { state, stop } = tab(() => answers[next++]());
  for (let i = 0; i < answers.length; i++) {
    mock.timers.tick(REFRESH_MS);
    await settle();
  }
  // A failure carries no view: the card has nothing to replace its numbers with.
  assert.deepEqual(state.updates, [
    { stale: false, view: VIEW },
    { stale: true },
    { stale: true },
    { stale: false, view: { ...VIEW, people: 3 } },
  ]);
  stop();
});

test('pollLive: a network error is a failure too', async () => {
  const { state, stop } = tab(() => Promise.reject(new TypeError('Failed to fetch')));
  mock.timers.tick(REFRESH_MS);
  await settle();
  assert.deepEqual(state.updates, [{ stale: true }]);
  stop();
});

test('pollLive: stopping ends the timer, the tab listener and any answer in flight', async () => {
  const { promise, resolve } = Promise.withResolvers<Response>();
  const { state, stop, show } = tab(() => promise);
  mock.timers.tick(REFRESH_MS);
  await settle();
  assert.equal(state.asked.length, 1);
  stop();
  assert.equal(state.listeners.size, 0);
  resolve(Response.json(VIEW));
  await settle();
  assert.deepEqual(state.updates, [], 'an answer after stop changes nothing');
  mock.timers.tick(5 * REFRESH_MS);
  show(true);
  await settle();
  assert.equal(state.asked.length, 1);
});
