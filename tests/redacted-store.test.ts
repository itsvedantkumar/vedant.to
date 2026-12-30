// Covers lib/redacted-store.ts. One password buys every line on the page, but
// buying a line and putting it on screen are separate: the strips the reader
// did not click stay strips, they just stop asking for the password.
//
// The store is module state with no reset, so every test uses its own lines.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  getKnown,
  getShown,
  learn,
  linesOnPage,
  register,
  show,
  subscribe,
} from '@/lib/redacted-store';

test('unlocking one line shows it and only it', () => {
  learn({ a1: 'first', a2: 'second' }, 'a1');

  assert.equal(getShown('a1'), 'first');
  assert.equal(getShown('a2'), null);
});

test('the sibling is paid for, so it never asks for the password again', () => {
  learn({ b1: 'first', b2: 'second' }, 'b1');

  assert.equal(getKnown('b2'), 'second');
});

test('clicking the paid sibling opens it', () => {
  learn({ c1: 'first', c2: 'second' }, 'c1');

  show('c2');
  assert.equal(getShown('c2'), 'second');
});

test('a line nobody paid for cannot be shown', () => {
  show('never-unlocked');
  assert.equal(getShown('never-unlocked'), null);
  assert.equal(getKnown('never-unlocked'), null);
});

test('subscribers hear every change, and unsubscribe stops that', () => {
  let calls = 0;
  const stop = subscribe(() => {
    calls += 1;
  });

  learn({ d1: 'a third line' }, 'd1');
  assert.equal(calls, 1);

  show('d1'); // already shown by learn, so nothing changes and nobody is told
  assert.equal(calls, 1);

  stop();
  learn({ d2: 'a fourth' }, 'd2');
  assert.equal(calls, 1);
});

test('an unlock asks for the clicked line first, then the others on the page, once each', () => {
  const stops = ['e1', 'e2', 'e2', 'e3'].map(register);
  assert.deepEqual(linesOnPage('e2'), ['e2', 'e1', 'e3']);

  // One of two equal strips goes away: the line is still on the page.
  stops[1]();
  assert.deepEqual(linesOnPage('e1'), ['e1', 'e2', 'e3']);

  // After a client-side navigation the old page's lines are not asked for.
  for (const stop of stops) stop();
  assert.deepEqual(linesOnPage('e4'), ['e4']);
});

test('an unlock never asks for more lines than the route takes', () => {
  const stops = Array.from({ length: 250 }, (_, i) => register(`f${i}`));
  const lines = linesOnPage('f249');
  assert.equal(lines.length, 200);
  assert.equal(lines[0], 'f249');
  for (const stop of stops) stop();
});
