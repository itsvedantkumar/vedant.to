// Covers the pure halves of components/diary/stream.ts: which moment of a
// video is not yet buffered, and which part probably holds it. The player
// itself runs against real browsers in tests/e2e/diary.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guessPart, uncovered } from '@/components/diary/stream';

test('uncovered: nothing buffered is uncovered from the start', () => {
  assert.equal(uncovered([], 0, 30), 0);
  assert.equal(uncovered([], 7.5, 30), 7.5);
});

test('uncovered: a window inside one range is covered', () => {
  assert.equal(uncovered([[0, 12]], 2, 8), null);
  assert.equal(uncovered([[0, 12]], 2, 12), null);
  assert.equal(
    uncovered(
      [
        [0, 4],
        [20, 30],
      ],
      21,
      30
    ),
    null
  );
});

test('uncovered: ranges 0.2 s apart count as one, so does a 0.2 s gap ahead of the start', () => {
  assert.equal(
    uncovered(
      [
        [0, 5],
        [5.2, 10],
      ],
      4,
      9
    ),
    null
  );
  assert.equal(uncovered([[0.2, 10]], 0, 9), null);
});

test('uncovered: a 0.5 s gap is found, and so is the end of what is buffered', () => {
  assert.equal(
    uncovered(
      [
        [0, 5],
        [5.5, 10],
      ],
      4,
      9
    ),
    5
  );
  assert.equal(uncovered([[0, 5]], 4, 9), 5);
  // The end is not joined: the file's last 0.2 s may still be in its last part.
  assert.equal(uncovered([[0, 9.8]], 4, 10), 9.8);
  assert.equal(
    uncovered(
      [
        [0, 5],
        [8, 10],
      ],
      6,
      9
    ),
    6
  );
  assert.equal(
    uncovered(
      [
        [0, 5],
        [8, 10],
      ],
      2,
      30
    ),
    5
  );
});

test('guessPart: proportional to the time, clamped to the last part', () => {
  assert.equal(guessPart(0, 60, 6), 0);
  assert.equal(guessPart(9.99, 60, 6), 0);
  assert.equal(guessPart(10, 60, 6), 1);
  assert.equal(guessPart(54, 60, 6), 5);
  assert.equal(guessPart(60, 60, 6), 5);
  assert.equal(guessPart(75, 60, 6), 5);
  assert.equal(guessPart(3, 60, 1), 0);
});

test('guessPart: an unknown length guesses the first part', () => {
  assert.equal(guessPart(42, 0, 6), 0);
});
