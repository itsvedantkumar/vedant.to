// Covers the diary page's video as first drawn, before anything is fetched or
// any camera is asked for: components/diary/video.tsx (a timeline entry's
// video) and components/diary/recorder.tsx (the record screen). Recording,
// sealing and playback run in a real browser (tests/e2e/diary.test.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Recorder } from '@/components/diary/recorder';
import { EntryVideo } from '@/components/diary/video';

const PART = 'AAAAAAAAAAAAAAAA';
const POSTER = 'PPPPPPPPPPPPPPPP';

const tile = renderToStaticMarkup(
  createElement(EntryVideo, {
    dataKey: {} as CryptoKey,
    video: {
      t: 'video/mp4',
      parts: [PART, 'BBBBBBBBBBBBBBBB'],
      ms: 65_000,
      w: 1280,
      h: 720,
      poster: { id: POSTER, t: 'image/jpeg', w: 640, h: 360 },
    },
    label: '7:42 pm',
    onExpired: () => {},
  })
);

test('the video is one group named for its entry', () => {
  assert.match(tile, /^<div role="group" aria-label="video, 7:42 pm entry"/);
});

test('its play button is named for the entry', () => {
  assert.match(tile, /<button[^>]* aria-label="play video, 7:42 pm entry"/);
});

test('a known length shows as a clock on the tile', () => {
  assert.match(tile, />1:05</);
});

test('nothing playable, and no file id, is on the page before play', () => {
  assert.doesNotMatch(tile, /blob:|AAAAAAAAAAAAAAAA|PPPPPPPPPPPPPPPP/);
});

test('the tile holds one hidden video without a source, ready for the tap', () => {
  const videos = tile.match(/<video[^>]*>/g) ?? [];
  assert.equal(videos.length, 1);
  assert.doesNotMatch(videos[0], /\ssrc=/);
  assert.doesNotMatch(videos[0], /\scontrols/);
  assert.match(videos[0], /aria-hidden="true"/);
  assert.match(videos[0], /opacity-0/);
});

test('an agent video of unknown length and size shows no clock', () => {
  const html = renderToStaticMarkup(
    createElement(EntryVideo, {
      dataKey: {} as CryptoKey,
      video: { t: 'video/webm', parts: [PART], ms: 0, w: 0, h: 0 },
      label: '9:03 am',
      onExpired: () => {},
    })
  );
  assert.doesNotMatch(html, /\d:\d\d</);
  assert.match(html, /aspect-ratio:1\.7777/);
});

test('the record screen first asks for the camera, offering no camera list and no file', () => {
  const html = renderToStaticMarkup(
    createElement(Recorder, {
      dataKey: {} as CryptoKey,
      proof: 'proof',
      take: null,
      onTake: () => {},
      onDrop: () => {},
      onSaved: () => {},
      onLeave: () => {},
      onLock: () => {},
      onExpired: () => {},
      onBusy: () => {},
    })
  );
  assert.match(html, /allow the camera and microphone to record\./);
  assert.doesNotMatch(html, /<select|blob:/);
});
