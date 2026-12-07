// Locks in the metadata-shadowing invariant behind commit 01155f3. Next.js
// merges route metadata SHALLOWLY per top-level key: when a page's metadata
// sets `openGraph` (or `twitter`, or `alternates`), that object REPLACES the
// root layout's object wholesale — nested keys are not merged. That is how
// `alternates.types` (the RSS/JSON feed discovery links) silently vanished
// from every content page for months: createMetadata set
// `alternates: { canonical }` and shadowed the root's `alternates.types`.
//
// The invariant: for every top-level metadata key that BOTH rootMetadata (the
// root layout's metadata) and createMetadata set as an object, the helper must
// re-supply every nested key the root sets. Otherwise adding one key to the
// root (a second openGraph image, a ttl) silently drops it from every content
// page, with no error anywhere.
//
// The direction root-only → helper-missing is the only bug: keys the helper
// sets that the root does not are fine and deliberately not asserted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Metadata } from 'next';
import { createMetadata, rootMetadata } from '@/lib/metadata';

/** Top-level key -> nested keys, for each key whose value is a plain object. */
function nestedKeys(meta: Metadata): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const [key, value] of Object.entries(meta)) {
    if (typeof value === 'object' && value?.constructor === Object) {
      map.set(key, Object.keys(value));
    }
  }
  return map;
}

const helperVariants: { label: string; meta: Metadata }[] = [
  {
    label: 'static page (no publishedAt)',
    meta: createMetadata({ title: 'Title', description: 'Desc', path: '/blog' }),
  },
  {
    label: 'article (publishedAt + updatedAt)',
    meta: createMetadata({
      title: 'Title',
      description: 'Desc',
      path: '/blog/post',
      publishedAt: '2025-01-01',
      updatedAt: '2025-02-01',
    }),
  },
];

for (const { label, meta } of helperVariants) {
  test(`createMetadata (${label}) re-supplies every nested key the root sets`, () => {
    const helper = nestedKeys(meta);
    for (const [topKey, rootNested] of nestedKeys(rootMetadata)) {
      // `title` is resolved by Next's title-template machinery, not by the
      // shallow merge: a page's string title is threaded through the root's
      // `title.template`, so the root's { default, template } is consumed,
      // not shadowed.
      if (topKey === 'title') continue;
      // Key the helper never sets (e.g. robots): the root's value survives
      // Next's shallow merge untouched. Not part of the invariant.
      if (!(topKey in meta)) continue;
      const helperNested = helper.get(topKey);
      assert.ok(
        helperNested,
        `metadata.${topKey} is an object in rootMetadata but createMetadata ` +
          `(${label}) sets it to a non-object, shadowing every nested key the root supplies`
      );
      for (const key of rootNested) {
        assert.ok(
          helperNested.includes(key),
          `${topKey}.${key} is set in rootMetadata but not by createMetadata ` +
            `(${label}). Next merges metadata shallowly per top-level key, so ` +
            `every content page that calls createMetadata silently drops ` +
            `${topKey}.${key}. Re-supply it in createMetadata (see FEED_TYPES).`
        );
      }
    }
  });
}

// --- regression: the exact bug that shipped -----------------------------------
// createMetadata sets `alternates` (for the canonical URL), which replaces the
// root layout's `alternates` wholesale. It must therefore carry the feed
// discovery links itself, or no content page emits them — the original bug.

test('createMetadata alternates includes the RSS and JSON feed discovery links', () => {
  for (const { label, meta } of helperVariants) {
    assert.deepEqual(
      meta.alternates?.types,
      { 'application/rss+xml': '/rss.xml', 'application/feed+json': '/feed.json' },
      `createMetadata (${label}) dropped the feed discovery links`
    );
  }
});
