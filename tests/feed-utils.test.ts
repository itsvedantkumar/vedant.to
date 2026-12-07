// Covers lib/feed-utils.ts getSortedFeedItems: every feed item carries a
// non-empty description. A post's is its trimmed excerpt, else the opening
// words of its body; a daily entry's is the opening words of its body. The
// Keystatic reader is stubbed via a module hook (same idiom as
// tests/draft-invariant.test.ts) so no fixture touches content/.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import type { getPublishedPosts as GetPublishedPosts } from '@/lib/posts';
import type { getPublishedDailyEntries as GetPublishedDailyEntries } from '@/lib/daily';

type PostRecord = Awaited<ReturnType<typeof GetPublishedPosts>>[number];
type DailyRecord = Awaited<ReturnType<typeof GetPublishedDailyEntries>>[number];

const readerStub =
  'data:text/javascript,' +
  encodeURIComponent(
    `const get = (key) => globalThis[key] ?? [];
     export const reader = {
       collections: {
         posts: { all: async () => get('__feedUtilsPosts') },
         daily: { all: async () => get('__feedUtilsDaily') },
       },
     };`
  );
register(
  'data:text/javascript,' +
    encodeURIComponent(
      `export function resolve(specifier, context, nextResolve) {
         if (
           specifier === './reader' &&
           context.parentURL &&
           /\\/lib\\/(posts|daily)\\.ts$/.test(context.parentURL)
         ) {
           return { url: ${JSON.stringify(readerStub)}, shortCircuit: true };
         }
         return nextResolve(specifier, context);
       }`
    ),
  import.meta.url
);

// Imported after register() so the reader stub is in place when it loads.
const { getSortedFeedItems } = await import('@/lib/feed-utils');

const body = async () => [
  { type: 'paragraph', children: [{ text: '' }] },
  { type: 'paragraph', children: [{ text: 'Opening words of the body.' }] },
];

function post(slug: string, excerpt: string): PostRecord {
  return {
    slug,
    entry: {
      title: `Title for ${slug}`,
      publishedAt: '2025-01-01',
      updatedAt: null,
      draft: false,
      excerpt,
      coverImage: null,
      content: body,
    },
  };
}

function daily(slug: string): DailyRecord {
  return {
    slug,
    entry: { slug, date: '2024-01-01', draft: false, content: body },
  };
}

function setContent(posts: PostRecord[], entries: DailyRecord[]): void {
  Reflect.set(globalThis, '__feedUtilsPosts', posts);
  Reflect.set(globalThis, '__feedUtilsDaily', entries);
}

test('post with an empty excerpt is described by its opening body words', async () => {
  setContent([post('a', '')], []);
  const [item] = await getSortedFeedItems();
  assert.equal(item.excerpt, 'Opening words of the body.');
});

test('post excerpt is used trimmed when present', async () => {
  setContent([post('a', '  Hand-written summary.  ')], []);
  const [item] = await getSortedFeedItems();
  assert.equal(item.excerpt, 'Hand-written summary.');
});

test('daily entry is described by its opening body words', async () => {
  setContent([], [daily('1-january-2024')]);
  const [item] = await getSortedFeedItems();
  assert.equal(item.excerpt, 'Opening words of the body.');
});
