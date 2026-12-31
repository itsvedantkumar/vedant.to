// lib/visitors/links.ts: which visitor ids are probably the same person. A
// shared fingerprint links only with a shared address or the same home
// line, and on an iPhone or iPad only with a shared address. Links are
// transitive, the owner's visitors link only to each other, and loyalty counts
// the days of the whole linked set. Ids and addresses are invented; addresses
// are documentation ranges.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { linkVisitors, type LinkNode, type Links } from '@/lib/visitors/links';

function node(id: string, over: Partial<LinkNode> = {}): LinkNode {
  return {
    id,
    fpId: null,
    apple: false,
    owner: false,
    addresses: [],
    line: null,
    days: ['2026-12-18'],
    ...over,
  };
}

const sameAsOf = (links: Links, id: string) => links.get(id)?.sameAs ?? [];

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
    node('own-1', { fpId: 'fp1', owner: true, addresses: ['203.0.113.1'] }),
    node('own-2', { fpId: 'fp1', owner: true, addresses: ['203.0.113.1'] }),
    node('guest', { fpId: 'fp1', addresses: ['203.0.113.1'] }),
  ]);
  assert.deepEqual(sameAsOf(links, 'own-1'), [
    { id: 'own-2', why: 'fingerprint+address' },
  ]);
  assert.deepEqual(sameAsOf(links, 'guest'), []);
});

test('5,000 ids on one fingerprint and one address link in under a second, each naming its nearest 50', () => {
  const nodes = Array.from({ length: 5000 }, (_, i) =>
    node(`id-${i}`, {
      fpId: 'fp1',
      addresses: ['203.0.113.1'],
      line: 'example broadband',
      days: [`2026-12-${String((i % 28) + 1).padStart(2, '0')}`],
    })
  );
  // CPU time of this process, not the wall clock: the full suite runs test
  // files side by side, and their start-up stretched the wall clock past a
  // second on runs where the linking itself took a tenth of that.
  const started = process.cpuUsage();
  const links = linkVisitors(nodes);
  const used = process.cpuUsage(started);
  const ms = (used.user + used.system) / 1000;
  assert.ok(ms < 1000, `took ${Math.round(ms)} ms`);
  assert.equal(links.size, 5000);
  for (const id of ['id-0', 'id-4999']) {
    const { sameAs, days } = links.get(id)!;
    assert.equal(sameAs.length, 50, id);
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

test('at the limit, shared addresses still come before the shared line, in the read’s order', () => {
  const line = 'example broadband';
  const nodes = [
    node('me', { fpId: 'fp1', addresses: ['203.0.113.1', '203.0.113.2'], line }),
    ...Array.from({ length: 60 }, (_, i) =>
      node(`line-${i}`, { fpId: 'fp1', addresses: [`198.51.100.${i}`], line })
    ),
    ...Array.from({ length: 30 }, (_, i) =>
      node(`addr-${i}`, { fpId: 'fp1', addresses: [`203.0.113.${2 - (i % 2)}`] })
    ),
  ];
  const ids = sameAsOf(linkVisitors(nodes), 'me').map((s) => s.id);
  assert.deepEqual(ids, [
    ...Array.from({ length: 30 }, (_, i) => `addr-${i}`),
    ...Array.from({ length: 20 }, (_, i) => `line-${i}`),
  ]);
});

test('an unlinked visitor keeps its own days', () => {
  const links = linkVisitors([node('solo', { days: ['2026-12-01', '2026-12-02'] })]);
  assert.deepEqual(links.get('solo'), { sameAs: [], days: 2 });
});
