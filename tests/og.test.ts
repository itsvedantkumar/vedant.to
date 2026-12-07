// Covers app/og/cards.ts ogCards: the OG cards prerendered at build are the
// home page, the four section pages, and every published post and daily entry,
// never a draft. The route has dynamicParams = false, so this list is the
// whole set of /og URLs that answer. The Keystatic reader is stubbed via a
// module hook (same idiom as tests/draft-invariant.test.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import type { getPublishedPosts as GetPublishedPosts } from '@/lib/posts';
import type { getPublishedDailyEntries as GetPublishedDailyEntries } from '@/lib/daily';
import { SITE_NAME } from '@/lib/constants';

type PostRecord = Awaited<ReturnType<typeof GetPublishedPosts>>[number];
type DailyRecord = Awaited<ReturnType<typeof GetPublishedDailyEntries>>[number];

const readerStub =
  'data:text/javascript,' +
  encodeURIComponent(
    `const get = (key) => globalThis[key] ?? [];
     export const reader = {
       collections: {
         posts: { all: async () => get('__ogPosts') },
         daily: { all: async () => get('__ogDaily') },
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
const { ogCards } = await import('@/app/og/cards');

function post(slug: string, publishedAt: string, draft: boolean): PostRecord {
  return {
    slug,
    entry: {
      title: `Title for ${slug}`,
      publishedAt,
      updatedAt: null,
      draft,
      excerpt: '',
      coverImage: null,
      content: async () => [],
    },
  };
}

function daily(slug: string, date: string, draft: boolean): DailyRecord {
  return { slug, entry: { slug, date, draft, content: async () => [] } };
}

test('one card per page, published post and daily entry; drafts get none', async () => {
  Reflect.set(globalThis, '__ogPosts', [
    post('live', '2025-01-01', false),
    post('secret', '2025-02-01', true),
    post('undated', '', false),
  ]);
  Reflect.set(globalThis, '__ogDaily', [
    daily('1-march-2025', '2025-03-01', false),
    daily('2-march-2025', '2025-03-02', true),
  ]);

  assert.deepEqual(await ogCards(), [
    { path: '/', title: SITE_NAME },
    { path: '/blog', title: 'Blog' },
    { path: '/daily', title: 'Daily' },
    { path: '/quotes', title: 'Quotes' },
    { path: '/sidequests', title: 'Sidequests' },
    { path: '/blog/live', title: 'Title for live' },
    { path: '/daily/1-march-2025', title: 'March 1, 2025' },
  ]);
});
