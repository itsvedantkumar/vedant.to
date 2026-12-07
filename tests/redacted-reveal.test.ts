// Covers components/redacted.tsx's revealed line. PostHog session replay
// records DOM text; only elements carrying its blockClass (`ph-no-capture`) are
// left out, so the decrypted line must carry it or it ends up in recordings.
//
// Server rendering always takes the sealed snapshot, so the seam is `Reveal`,
// the element `Redacted` renders once a line is open.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Reveal } from '@/components/redacted';

test('revealed text is blocked from session replay', () => {
  const html = renderToStaticMarkup(createElement(Reveal, { text: 'secret line' }));
  const classes = html.match(/class="([^"]*)"/)?.[1].split(' ') ?? [];
  assert.ok(classes.includes('ph-no-capture'), `classes were ${JSON.stringify(classes)}`);
  assert.match(html, />secret line</);
});
