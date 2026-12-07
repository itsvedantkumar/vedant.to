// Covers lib/reading-time.ts: readingStats counts an .mdoc source's words,
// and getReadingStats finds the source for a slug without ever leaving
// content/posts. No test writes into the repo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getReadingStats, readingStats } from '@/lib/reading-time';

test('strips frontmatter and rounds minutes up (250 words / 200 wpm -> 2 min)', () => {
  assert.deepEqual(readingStats(`---\ntitle: x\n---\n${'word '.repeat(250)}`), {
    words: 250,
    minutes: 2,
  });
});

test('minutes is floored at 1 even for very short bodies', () => {
  assert.deepEqual(readingStats('---\ntitle: x\n---\none two three\n'), {
    words: 3,
    minutes: 1,
  });
});

test('invalid slug shape (path traversal / non [a-z0-9-] chars) short-circuits to a safe default', () => {
  assert.deepEqual(getReadingStats('../../etc/passwd'), { words: 0, minutes: 1 });
  assert.deepEqual(getReadingStats('has spaces'), { words: 0, minutes: 1 });
  assert.deepEqual(getReadingStats('under_score'), { words: 0, minutes: 1 });
});

test('valid slug shape but no matching file falls back via catch, not a throw', () => {
  assert.deepEqual(getReadingStats('slug-that-does-not-exist-anywhere'), {
    words: 0,
    minutes: 1,
  });
});
