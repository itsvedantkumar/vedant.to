// The flow chart's geometry: which nodes each column keeps, how many visits
// each carries, where they stack, and the bands between them; and the list of
// most common journeys beside it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  layoutFlow,
  topJourneys,
  type FlowChart,
  type FlowNode,
} from '@/lib/posthog/flow';
import type { FlowRow } from '@/lib/posthog/query';

const ROWS: FlowRow[] = [
  { source: 'direct', pages: ['/', null, null], visits: 157 },
  { source: 'direct', pages: ['/', '/a', '/'], visits: 9 },
  { source: 'google.com', pages: ['/', '/a', null], visits: 5 },
  { source: 't.co', pages: ['/b', null, null], visits: 4 },
];

const TITLES = new Map([
  ['/', 'home page'],
  ['/a', 'Post A'],
]);

function node(chart: FlowChart, column: number, label: string) {
  const found = chart.nodes.find((n) => n.column === column && n.label === label);
  assert.ok(found, `column ${column} has ${label}`);
  return found;
}

test('wide: four columns with their headings and visits', () => {
  const chart = layoutFlow(ROWS, TITLES, 'wide');
  assert.ok(chart);
  assert.equal(chart.width, 1000);
  assert.equal(chart.height, 400);
  assert.deepEqual(
    chart.headings.map((h) => h.text),
    ['came from', 'first page', 'second page', 'third page']
  );
  assert.equal(chart.headings[0].x, 0);
  assert.equal(node(chart, 0, 'direct').visits, 166);
  assert.equal(node(chart, 1, 'home page').visits, 171);
  assert.equal(node(chart, 1, '/b').visits, 4);
  assert.equal(node(chart, 2, 'Post A').visits, 14);
  assert.equal(node(chart, 3, 'home page').visits, 9);
  assert.equal(node(chart, 3, 'left the site').visits, 5);
});

test('wide: visits that left sit lowest and their bands are grey', () => {
  const chart = layoutFlow(ROWS, TITLES, 'wide');
  assert.ok(chart);
  const left = node(chart, 2, 'left the site');
  assert.equal(left.visits, 161);
  assert.equal(left.kind, 'left');
  for (const other of chart.nodes.filter((n) => n.column === 2 && n !== left)) {
    assert.ok(other.y < left.y, `${other.label} above left the site`);
  }
  const intoLeft = chart.bands.filter((b) => b.title.includes('→ left the site'));
  assert.ok(intoLeft.length > 0);
  for (const band of chart.bands) {
    assert.equal(band.left, band.title.includes('→ left the site'), band.title);
    assert.match(band.d, /^M.*Z$/);
  }
  assert.ok(chart.bands.some((b) => b.title === 'direct → home page: 166 visits'));
});

test('wide: nodes stack from the header down with the gap, inside the chart', () => {
  const chart = layoutFlow(ROWS, TITLES, 'wide');
  assert.ok(chart);
  for (let column = 0; column < 4; column++) {
    const stack: FlowNode[] = chart.nodes.filter((n) => n.column === column);
    assert.equal(stack[0].y, 34);
    for (let i = 1; i < stack.length; i++) {
      const above = stack[i - 1];
      assert.equal(stack[i].y, above.y + above.height + 14);
    }
    const last = stack.at(-1);
    assert.ok(last && last.y + last.height <= chart.height + 0.001);
    assert.equal(stack[0].x, (column * (1000 - 150 - 8)) / 3);
  }
});

test('narrow: three columns, no third page', () => {
  const chart = layoutFlow(ROWS, TITLES, 'narrow');
  assert.ok(chart);
  assert.equal(chart.width, 340);
  assert.equal(chart.headings.length, 3);
  assert.ok(chart.nodes.every((n) => n.column < 3));
  assert.equal(node(chart, 2, 'left the site').visits, 161);
});

test('a column keeps its four biggest keys; the rest are other', () => {
  const rows: FlowRow[] = [60, 50, 40, 30, 20, 10].map((visits, i) => ({
    source: `s${i}`,
    pages: [`/p${i}`, null, null],
    visits,
  }));
  const chart = layoutFlow(rows, new Map(), 'wide');
  assert.ok(chart);
  assert.deepEqual(
    chart.nodes.filter((n) => n.column === 0).map((n) => [n.label, n.visits, n.kind]),
    [
      ['s0', 60, 'named'],
      ['s1', 50, 'named'],
      ['s2', 40, 'named'],
      ['s3', 30, 'named'],
      ['other sources', 30, 'other'],
    ]
  );
  assert.equal(node(chart, 1, 'other pages').visits, 30);
});

test('no rows: no chart', () => {
  assert.equal(layoutFlow([], TITLES, 'wide'), null);
});

test('topJourneys: source, titles, and `left` only when the exit is known', () => {
  assert.deepEqual(topJourneys(ROWS, TITLES), [
    { steps: ['direct', 'home page', 'left'], visits: 157 },
    { steps: ['direct', 'home page', 'Post A', 'home page'], visits: 9 },
    { steps: ['google.com', 'home page', 'Post A', 'left'], visits: 5 },
    { steps: ['t.co', '/b', 'left'], visits: 4 },
  ]);
  assert.equal(topJourneys(ROWS, TITLES, 2).length, 2);
});
