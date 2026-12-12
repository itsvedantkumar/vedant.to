// Covers components/diary/audio.tsx as first drawn, before anything is
// fetched: the names a screen reader (and the browser test) finds the entry's
// audio by. Playback itself is proven in a real browser (tests/e2e/diary.test.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { EntryAudio } from '@/components/diary/audio';

const html = renderToStaticMarkup(
  createElement(EntryAudio, {
    dataKey: {} as CryptoKey,
    audio: [
      { id: 'AAAAAAAAAAAAAAAA', t: 'audio/ogg' },
      { id: 'BBBBBBBBBBBBBBBB', t: 'video/mp4' },
    ],
    label: '7:42 pm',
    onExpired: () => {},
  })
);

test('the audio is one group named for its entry', () => {
  assert.match(html, /^<div role="group" aria-label="audio, 7:42 pm entry"/);
});

test('each file shows as opening, by its place in the entry', () => {
  const opening = [...html.matchAll(/role="status" aria-label="([^"]+)"/g)].map(
    (m) => m[1]
  );
  assert.deepEqual(opening, [
    'opening audio 1 of 2, 7:42 pm entry',
    'opening audio 2 of 2, 7:42 pm entry',
  ]);
});

test('nothing playable is on the page before the file is opened', () => {
  assert.doesNotMatch(html, /<audio|<button|blob:|AAAAAAAAAAAAAAAA/);
});
