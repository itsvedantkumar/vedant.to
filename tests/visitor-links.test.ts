// lib/visitors/links.ts: which visitor ids are the same person. An id a
// restore replaced is the same browser and folds into the id that survives;
// a shared fingerprint links only with a shared address or the same home
// line, and on an iPhone or iPad only with a shared address. Links are
// transitive, the owner's visitors link only to each other, and loyalty counts
// the days of the whole linked set. Ids and addresses are invented; addresses
// are documentation ranges.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  foldRestores,
  linkVisitors,
  type LinkNode,
  type Links,
} from '@/lib/visitors/links';

function node(id: string, over: Partial<LinkNode> = {}): LinkNode {
  return {
    id,
    fpId: null,
    apple: false,
    mine: false,
    addresses: [],
    line: null,
    days: ['2026-12-18'],
    ...over,
  };
}

const sameAsOf = (links: Links, id: string) => links.get(id)?.sameAs ?? [];

test('an id a restore replaced folds into the restored id', () => {
  const into = foldRestores(['fresh', 'kept', 'other'], [['kept', 'fresh']]);
  assert.deepEqual([...into], [['fresh', 'kept']]);
});

test('a chain of restores folds into the one id never replaced', () => {
  // a replaced b, then b (restored once) replaced c.
  const into = foldRestores(
    ['c', 'b', 'a', 'other'],
    [
      ['a', 'b'],
      ['b', 'c'],
    ]
  );
  assert.deepEqual(
    new Map(into),
    new Map([
      ['b', 'a'],
      ['c', 'a'],
    ])
  );
});

test('a restore naming an id outside the census folds nothing', () => {
  assert.equal(foldRestores(['kept'], [['kept', 'gone']]).size, 0);
  assert.equal(foldRestores(['fresh'], [['gone', 'fresh']]).size, 0);
});

test('restores that replace each other still fold into one id, the newest', () => {
  const into = foldRestores(
    ['x', 'y'],
    [
      ['x', 'y'],
      ['y', 'x'],
    ]
  );
  assert.deepEqual([...into], [['y', 'x']]);
});

test('a shared fingerprint links with a shared address, from either source', () => {
  const links = linkVisitors([
    node('a', { fpId: 'fp1', addresses: ['203.0.113.1'] }),
    node('b', { fpId: 'fp1', addresses: ['198.51.100.7', '203.0.113.1'] }),
  ]);
  assert.deepEqual(sameAsOf(links, 'a'), [{ id: 'b', why: 'fingerprint+address' }]);
});

test('a shared fingerprint links on the same home line without a shared address', () => {
  const links = linkVisitors([
    node('a', { fpId: 'fp1', addresses: ['203.0.113.1'], line: 'example broadband' }),
    node('b', { fpId: 'fp1', addresses: ['203.0.113.2'], line: 'example broadband' }),
    node('c', { fpId: 'fp1', addresses: ['203.0.113.3'], line: 'other broadband' }),
  ]);
  assert.deepEqual(sameAsOf(links, 'a'), [{ id: 'b', why: 'fingerprint+line' }]);
  assert.deepEqual(sameAsOf(links, 'c'), []);
});

test('a fingerprint alone links nothing, and different fingerprints never link', () => {
  const links = linkVisitors([
    node('a', { fpId: 'fp1', addresses: ['203.0.113.1'] }),
    node('b', { fpId: 'fp1', addresses: ['203.0.113.2'] }),
    node('c', { fpId: 'fp2', addresses: ['203.0.113.1'] }),
    node('d', { addresses: ['203.0.113.1'] }),
  ]);
  for (const id of ['a', 'b', 'c', 'd']) assert.deepEqual(sameAsOf(links, id), [], id);
});

test('on an iPhone or iPad a shared fingerprint and line are not enough: the address is required', () => {
  const line = 'example broadband';
  const links = linkVisitors([
    node('p1', { fpId: 'fpi', apple: true, addresses: ['203.0.113.1'], line }),
    node('p2', { fpId: 'fpi', apple: true, addresses: ['203.0.113.2'], line }),
    node('p3', { fpId: 'fpi', apple: true, addresses: ['203.0.113.2'] }),
  ]);
  assert.deepEqual(sameAsOf(links, 'p1'), []);
  assert.deepEqual(sameAsOf(links, 'p2'), [{ id: 'p3', why: 'fingerprint+address' }]);
});

test('links chain: a to b by address, b to c by line, so a and c are one person', () => {
  const line = 'example broadband';
  const links = linkVisitors([
    node('a', { fpId: 'fp1', addresses: ['203.0.113.1'], days: ['2026-12-01'] }),
    node('b', {
      fpId: 'fp1',
      addresses: ['203.0.113.1'],
      line,
      days: ['2026-12-01', '2026-12-05'],
    }),
    node('c', { fpId: 'fp1', addresses: ['203.0.113.2'], line, days: ['2026-12-09'] }),
  ]);
  assert.deepEqual(sameAsOf(links, 'a'), [
    { id: 'b', why: 'fingerprint+address' },
    { id: 'c', why: 'fingerprint+line' },
  ]);
  assert.deepEqual(sameAsOf(links, 'c'), [
    { id: 'b', why: 'fingerprint+line' },
    { id: 'a', why: 'fingerprint+address' },
  ]);
  // Three distinct days across the set: a regular, though no one id is.
  for (const id of ['a', 'b', 'c']) assert.equal(links.get(id)?.days, 3, id);
});

test('the owner’s visitors link only to each other by fingerprint', () => {
  const links = linkVisitors([
    node('own-1', { fpId: 'fp1', mine: true, addresses: ['203.0.113.1'] }),
    node('own-2', { fpId: 'fp1', mine: true, addresses: ['203.0.113.1'] }),
    node('guest', { fpId: 'fp1', addresses: ['203.0.113.1'] }),
  ]);
  assert.deepEqual(sameAsOf(links, 'own-1'), [
    { id: 'own-2', why: 'fingerprint+address' },
  ]);
  assert.deepEqual(sameAsOf(links, 'guest'), []);
});

test('800 ids on one fingerprint and one address link in under a second', () => {
  const nodes = Array.from({ length: 800 }, (_, i) =>
    node(`id-${i}`, {
      fpId: 'fp1',
      addresses: ['203.0.113.1'],
      line: 'example broadband',
      days: [`2026-12-${String((i % 28) + 1).padStart(2, '0')}`],
    })
  );
  const started = performance.now();
  const links = linkVisitors(nodes);
  const ms = performance.now() - started;
  assert.ok(ms < 1000, `took ${Math.round(ms)} ms`);
  assert.equal(links.size, 800);
  for (const id of ['id-0', 'id-799']) {
    const { sameAs, days } = links.get(id)!;
    assert.equal(sameAs.length, 799, id);
    assert.ok(sameAs.every((s) => s.why === 'fingerprint+address'));
    assert.equal(days, 28);
  }
  assert.deepEqual(
    links
      .get('id-5')!
      .sameAs.slice(0, 3)
      .map((s) => s.id),
    ['id-0', 'id-1', 'id-2']
  );
});

test('an unlinked visitor keeps its own days', () => {
  const links = linkVisitors([node('solo', { days: ['2026-12-01', '2026-12-02'] })]);
  assert.deepEqual(links.get('solo'), { sameAs: [], days: 2 });
});
