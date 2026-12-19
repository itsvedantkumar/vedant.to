// lib/visitors/cards.ts: the headline, chart, visits, sources and pages cards
// added up from the visitors the read holds. Each number below is counted by
// hand from the fixture, so a change in what a card counts shows here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cardsOf } from '@/lib/visitors/cards';
import type { Visitor, VisitorWindow, Visitors } from '@/lib/visitors/read';

const NOW = 100_000;

/** Only the window counts on the cards; the rest of a visitor is not read. */
function visitor(id: string, current: boolean, window: Partial<VisitorWindow>): Visitor {
  return {
    id,
    current,
    window: {
      views: new Map(),
      pages: [],
      scroll: new Map(),
      visits: new Map(),
      seconds: new Map(),
      sources: new Map(),
      ...window,
    },
  } as unknown as Visitor;
}

// Seen in the range on days 6 and 7, and the period before on day 5.
const A = visitor('a', true, {
  views: new Map([
    [NOW + 6, 2],
    [NOW + 7, 1],
    [5, 1],
  ]),
  pages: ['/', '/notes'],
  scroll: new Map([
    ['/', { sum: 0.5, n: 1 }],
    ['/notes', { sum: 1.6, n: 2 }],
  ]),
  visits: new Map([
    [NOW + 6, 1],
    [NOW + 7, 1],
    [5, 1],
  ]),
  seconds: new Map([
    [NOW + 6, 30],
    [NOW + 7, 90],
    [5, 10],
  ]),
  sources: new Map([
    ['Organic Search\nwww.google.com', 1],
    ['Direct\n$direct', 1],
  ]),
});

// Only in the range, on day 7.
const B = visitor('b', true, {
  views: new Map([[NOW + 7, 3]]),
  pages: ['/'],
  scroll: new Map([['/', { sum: 1, n: 1 }]]),
  visits: new Map([[NOW + 7, 1]]),
  seconds: new Map([[NOW + 7, 60]]),
  sources: new Map([['Referral\nnews.example.org', 1]]),
});

// Only in the period before, on day 3: counts in "before", nowhere else.
const C = visitor('c', false, {
  views: new Map([[3, 4]]),
  visits: new Map([[3, 2]]),
  seconds: new Map([[3, 100]]),
});

// In the read but not kept (automated, or V's own without `include mine`).
const D = visitor('d', true, {
  views: new Map([[NOW + 7, 50]]),
  pages: ['/', '/feed.xml'],
  scroll: new Map([['/', { sum: 0, n: 5 }]]),
  visits: new Map([[NOW + 7, 9]]),
  seconds: new Map([[NOW + 7, 9000]]),
  sources: new Map([['\n$direct', 9]]),
});

function readOf(visitors: Visitor[]): Visitors {
  return {
    now: '2026-12-19T12:00:00.000000+05:30',
    today: '2026-12-19',
    hourNow: 12,
    visitors,
    serverSince: null,
  };
}

const READ = readOf([A, B, C, D]);

test('the overview counts kept visitors in each period, by hand', () => {
  const { overview } = cardsOf('7d', READ, [A, B, C]);
  assert.equal(overview.unit, 'day');
  // A 7-day window touches 8 dates, ending today.
  assert.equal(overview.labels.length, 8);
  assert.equal(overview.labels.at(-1), 'Dec 19');
  const [visitors, views, visits, seconds] = overview.metrics;
  const zeros = new Array<number>(8).fill(0);
  const at = (pairs: [number, number][]) => {
    const out = [...zeros];
    for (const [i, n] of pairs) out[i] = n;
    return out;
  };

  assert.deepEqual(visitors, {
    key: 'visitors',
    total: 2, // A and B
    before: 2, // A and C
    now: at([
      [6, 1],
      [7, 2],
    ]),
    prev: at([
      [3, 1],
      [5, 1],
    ]),
  });
  assert.deepEqual(views, {
    key: 'views',
    total: 6,
    before: 5,
    now: at([
      [6, 2],
      [7, 4],
    ]),
    prev: at([
      [3, 4],
      [5, 1],
    ]),
  });
  assert.deepEqual(visits, {
    key: 'visits',
    total: 3,
    before: 3,
    now: at([
      [6, 1],
      [7, 2],
    ]),
    prev: at([
      [3, 2],
      [5, 1],
    ]),
  });
  // 180 s over 3 visits; 110 s over 3 visits rounds to 37.
  assert.deepEqual(seconds, {
    key: 'seconds',
    total: 60,
    before: 37,
    now: at([
      [6, 30],
      [7, 75],
    ]),
    prev: at([
      [3, 50],
      [5, 10],
    ]),
  });
});

test('sources count the range’s visits of kept visitors only', () => {
  const { sources } = cardsOf('7d', READ, [A, B, C]);
  assert.deepEqual(sources, {
    channels: [
      { label: 'search', count: 1 },
      { label: 'direct or apps', count: 1 },
      { label: 'other sites', count: 1 },
    ],
    sites: [
      { label: 'google.com', count: 1 },
      { label: 'news.example.org', count: 1 },
    ],
  });
});

test('pages: kept visitors per page, depth averaged over every measured leave', () => {
  const { pages } = cardsOf('7d', READ, [A, B, C]);
  assert.deepEqual(pages, [
    { path: '/', visitors: 2, depth: 75 },
    { path: '/notes', visitors: 1, depth: 80 },
  ]);
});

test('pages: the top eight, ties by path, depth null when never measured', () => {
  const paths = ['/i', '/h', '/g', '/f', '/e', '/d', '/c', '/b', '/a'];
  const many = [
    visitor('m1', true, { pages: paths }),
    visitor('m2', true, { pages: ['/i'] }),
  ];
  const { pages } = cardsOf('30d', readOf(many), many);
  assert.deepEqual(
    pages.map((p) => [p.path, p.visitors, p.depth]),
    [
      ['/i', 2, null],
      ['/a', 1, null],
      ['/b', 1, null],
      ['/c', 1, null],
      ['/d', 1, null],
      ['/e', 1, null],
      ['/f', 1, null],
      ['/g', 1, null],
    ]
  );
});

test('today’s chart is hourly up to this hour, the period before on the same x', () => {
  const v = visitor('t', true, {
    views: new Map([
      [NOW + 9, 2],
      [11, 1],
    ]),
  });
  const { overview } = cardsOf('today', readOf([v]), [v]);
  assert.equal(overview.unit, 'hour');
  assert.equal(overview.labels.length, 13);
  assert.equal(overview.metrics[1].now[9], 2);
  assert.equal(overview.metrics[1].prev[11], 1);
  assert.equal(overview.metrics[0].before, 1);
});

test('nobody kept: every card is empty, nothing thrown', () => {
  const cards = cardsOf('7d', READ, []);
  assert.deepEqual(cards.sources, { channels: [], sites: [] });
  assert.deepEqual(cards.pages, []);
  for (const m of cards.overview.metrics) {
    assert.equal(m.total, 0);
    assert.equal(m.before, 0);
    assert.ok(m.now.every((n) => n === 0));
  }
});
