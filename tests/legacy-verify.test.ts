/**
 * legacy-verify compares each live archive page with legacy/site. Cloudflare's
 * bot detection appends one inline challenge script at the edge; the compare
 * must ignore exactly that and nothing else, or a real regression (a script
 * that crept back into the bake) would pass unnoticed.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripEdgeInjections } from '../scripts/lib/legacy-content.mjs';

// Captured verbatim from a live old.vedant.to response.
const challenge = readFileSync(
  new URL('./fixtures/cf-challenge.txt', import.meta.url),
  'utf8'
);
const page =
  '<html><head><script type="application/ld+json">{"@type":"Person"}</script></head>' +
  '<body><p>The Mask</p></body></html>';
const served = (html: string) => html.replace('</body>', `${challenge}</body>`);

test('the Cloudflare challenge snippet is stripped from a served page', () => {
  assert.equal(stripEdgeInjections(served(page)), page);
});

test('any other injected script still differs from the bake', () => {
  const tampered = page.replace('</body>', '<script>alert(1)</script></body>');
  assert.notEqual(stripEdgeInjections(served(tampered)), page);
});

test('JSON-LD in the bake is left alone', () => {
  assert.equal(stripEdgeInjections(page), page);
});
