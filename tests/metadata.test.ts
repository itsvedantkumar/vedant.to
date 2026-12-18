// Covers lib/metadata.ts. coverImageUrl — recently consolidated from three
// divergent copies. Locks in: absolute/root-relative pass through, a bare
// relative path is deliberately NOT fabricated into a URL, and nullish/empty
// input returns undefined so callers fall back to the generated OG image.
// ogImageUrl — a page's card is the static file at /og/<canonical path>, and
// page metadata and JSON-LD both point at it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { coverImageUrl, createMetadata, ogImageUrl } from '@/lib/metadata';
import { articleSchema, siteSchema } from '@/lib/json-ld';
import { SITE_URL } from '@/lib/constants';

test('ogImageUrl maps a canonical path to its static card', () => {
  assert.equal(ogImageUrl('/blog/x'), `${SITE_URL}/og/blog/x`);
  assert.equal(ogImageUrl('/'), `${SITE_URL}/og`);
});

test('post metadata and JSON-LD default to the static card', () => {
  const card = `${SITE_URL}/og/blog/x`;
  const meta = createMetadata({
    title: 'X',
    description: 'd',
    path: '/blog/x',
    publishedAt: '2025-01-01',
  });
  assert.deepEqual(meta.openGraph?.images, [
    { url: card, width: 1200, height: 630, alt: 'X' },
  ]);
  assert.deepEqual(meta.twitter?.images, [card]);
  const schema = articleSchema({
    title: 'X',
    description: 'd',
    path: '/blog/x',
    publishedAt: '2025-01-01',
  });
  assert.equal(schema.image, card);
});

// Readers' tools take `@context` off the top-level value (one in Safari threw
// `undefined is not an object (evaluating 'r["@context"].toLowerCase')` on an array).
test('the site-wide JSON-LD is one object with a @context, the entities in its @graph', () => {
  const schema: unknown = JSON.parse(JSON.stringify(siteSchema()));
  assert.ok(schema && typeof schema === 'object' && !Array.isArray(schema));
  const { '@context': context, '@graph': graph } = schema as Record<string, unknown>;
  assert.equal(context, 'https://schema.org');
  assert.deepEqual(
    (graph as { '@type': string }[]).map((node) => node['@type']),
    ['WebSite', 'Person']
  );
});

test('a daily entry JSON-LD names its own URL and card', () => {
  const schema = articleSchema({
    title: 'D',
    description: 'd',
    path: '/daily/7-june-2026',
    publishedAt: '2026-06-07',
  });
  assert.equal(schema.mainEntityOfPage, `${SITE_URL}/daily/7-june-2026`);
  assert.equal(schema.image, `${SITE_URL}/og/daily/7-june-2026`);
});

test('a cover image does not claim the generated card dimensions', () => {
  const cover = 'https://cdn.example.com/c.webp';
  const meta = createMetadata({ title: 'T', description: 'd', path: '/p', image: cover });
  assert.deepEqual(meta.openGraph?.images, [{ url: cover, alt: 'T' }]);
  assert.deepEqual(meta.twitter?.images, [cover]);
});

test('absolute https:// URL passes through unchanged', () => {
  assert.equal(
    coverImageUrl('https://cdn.example.com/a.png'),
    'https://cdn.example.com/a.png'
  );
});

test('leading-slash path is joined with SITE_URL', () => {
  assert.equal(coverImageUrl('/images/posts/a.png'), `${SITE_URL}/images/posts/a.png`);
});

test('bare relative path returns undefined instead of fabricating a URL', () => {
  assert.equal(coverImageUrl('images/posts/a.png'), undefined);
});

test('http:// (non-https) is not recognized as absolute', () => {
  // Only https:// is special-cased; a plain http URL is unrecognized data.
  assert.equal(coverImageUrl('http://example.com/a.png'), undefined);
});

test('null returns undefined', () => {
  assert.equal(coverImageUrl(null), undefined);
});

test('undefined returns undefined', () => {
  assert.equal(coverImageUrl(undefined), undefined);
});

test('empty string returns undefined', () => {
  assert.equal(coverImageUrl(''), undefined);
});
