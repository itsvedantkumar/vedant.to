// Covers lib/feed-utils.ts getSortedFeedItems: every feed item carries a
// non-empty description. A post's is its trimmed excerpt, else the opening
// words of its body; a daily entry's is the opening words of its body. The
// Keystatic reader is replaced by tests/fakes/reader.ts, so no fixture touches
// content/.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { getPublishedPosts as GetPublishedPosts } from '@/lib/posts';
import type { getPublishedDailyEntries as GetPublishedDailyEntries } from '@/lib/daily';
import { stub } from '@/tests/alias-hook.mjs';
import { content } from '@/tests/fakes/reader';

type PostRecord = Awaited<ReturnType<typeof GetPublishedPosts>>[number];
type DailyRecord = Awaited<ReturnType<typeof GetPublishedDailyEntries>>[number];

stub('@/lib/reader', '@/tests/fakes/reader');
// Dynamic, not static: the stub has to be in place before lib/posts loads.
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
  content.posts = posts;
  content.daily = entries;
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
