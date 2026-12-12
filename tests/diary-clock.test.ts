// Covers components/diary/clock.ts, the time beside each audio file on the
// diary page: what it says before, during and after playback, and that a
// duration the browser cannot know (a live-recorded WebM, a broken header)
// never shows as "Infinity" or "NaN".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clock, playerTime, sliderTime } from '@/components/diary/clock';

test('m:ss under an hour, h:mm:ss from one hour, seconds rounded down', () => {
  assert.equal(clock(0), '0:00');
  assert.equal(clock(5.99), '0:05');
  assert.equal(clock(65), '1:05');
  assert.equal(clock(599), '9:59');
  assert.equal(clock(3599.9), '59:59');
  assert.equal(clock(3600), '1:00:00');
  assert.equal(clock(3725), '1:02:05');
  assert.equal(clock(36_000), '10:00:00');
});

test('a value the browser cannot know reads as 0:00', () => {
  for (const s of [NaN, Infinity, -Infinity, -3])
    assert.equal(clock(s), '0:00', String(s));
});

test('not started: the total', () => {
  assert.equal(playerTime(0, 125, false), '2:05');
});

test('playing or past 0: elapsed / total', () => {
  assert.equal(playerTime(0, 125, true), '0:00 / 2:05');
  assert.equal(playerTime(3.4, 125, true), '0:03 / 2:05');
  // Paused part way.
  assert.equal(playerTime(61, 125, false), '1:01 / 2:05');
  assert.equal(playerTime(30, 3725, true), '0:30 / 1:02:05');
});

test('elapsed never passes the total', () => {
  assert.equal(playerTime(126, 125, true), '2:05 / 2:05');
});

test('unknown duration: elapsed alone', () => {
  assert.equal(playerTime(0, null, false), '0:00');
  assert.equal(playerTime(42, null, true), '0:42');
});

test('a duration that is not finite and positive counts as unknown', () => {
  for (const d of [Infinity, NaN, 0, -1]) {
    const text = playerTime(7, d, true);
    assert.equal(text, '0:07', String(d));
  }
  assert.doesNotMatch(playerTime(NaN, Infinity, true), /NaN|Infinity/);
});

test('the slider says where it is in words', () => {
  assert.equal(sliderTime(61, 125), '1:01 of 2:05');
  assert.equal(sliderTime(0, 3725), '0:00 of 1:02:05');
  assert.equal(sliderTime(200, 125), '2:05 of 2:05');
});
