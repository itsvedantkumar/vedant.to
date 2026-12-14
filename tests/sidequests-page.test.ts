// Covers app/(site)/sidequests/page.tsx: which bullets are sealed behind a
// <Redacted> strip, and the order of the public ones around them. The sealed
// text lives only in REDACTED_LINES, so this file names positions, never text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import SidequestsPage from '@/app/(site)/sidequests/page';

const html = renderToStaticMarkup(createElement(SidequestsPage));
const STRIP = /^<button[^>]*class="redacted-strip"[^>]*>[\s\S]*<\/button>$/;

/** Inner HTML of each <li> in the list under the section titled `title`. */
function bullets(title: string): string[] {
  const start = html.indexOf(`>${title}</h2>`);
  assert.ok(start >= 0, `no section ${title}`);
  const list = html.slice(start).match(/<ul\b[^>]*>([\s\S]*?)<\/ul>/)?.[1] ?? '';
  return [...list.matchAll(/<li>([\s\S]*?)<\/li>/g)].map((m) => m[1]);
}

test('five lines are sealed', () => {
  assert.equal(html.match(/class="redacted-strip"/g)?.length, 5);
});

test('9th grade bullet 2 and 10th grade bullet 1 are strips and nothing else', () => {
  assert.match(bullets('In 9th grade (2021):')[1], STRIP);
  assert.match(bullets('In 10th grade (2022):')[0], STRIP);
});

test('sophomore year: the $500k line follows the $50k one, above the last strip', () => {
  const items = bullets('In Sophomore Year (2026):');
  const at = items.findIndex((item) => item.includes('Earned $50k'));
  assert.ok(at >= 0);
  assert.equal(
    items[at + 1],
    'Made &gt;$500k in profits from a traditional business (non-startup), ran with 2 friends for ~3 months'
  );
  assert.equal(items.length, at + 3);
  assert.match(items[at + 2], STRIP);
});
