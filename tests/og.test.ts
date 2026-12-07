// Covers app/og/cards.ts ogCards: the OG cards prerendered at build are the
// home page, the four section pages, and every published post and daily entry,
// never a draft. The route has dynamicParams = false, so this list is the
// whole set of /og URLs that answer. The Keystatic reader is replaced by
// tests/fakes/reader.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { getPublishedPosts as GetPublishedPosts } from '@/lib/posts';
import type { getPublishedDailyEntries as GetPublishedDailyEntries } from '@/lib/daily';
import { SITE_NAME } from '@/lib/constants';
import { stub } from '@/tests/alias-hook.mjs';
import { content } from '@/tests/fakes/reader';

type PostRecord = Awaited<ReturnType<typeof GetPublishedPosts>>[number];
type DailyRecord = Awaited<ReturnType<typeof GetPublishedDailyEntries>>[number];

stub('@/lib/reader', '@/tests/fakes/reader');
// Dynamic, not static: the stub has to be in place before lib/posts loads.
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
  content.posts = [
    post('live', '2025-01-01', false),
    post('secret', '2025-02-01', true),
    post('undated', '', false),
  ];
  content.daily = [
    daily('1-march-2025', '2025-03-01', false),
    daily('2-march-2025', '2025-03-02', true),
  ];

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
