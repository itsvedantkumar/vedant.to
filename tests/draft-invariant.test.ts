// Covers the site's critical invariant: a post with draft: true (or no
// publishedAt) must never appear on the live site or in any feed. This file
// exercises the filter and sort in getPublishedPosts / getPublishedPost
// (lib/posts.ts) and getPublishedDailyEntries / getPublishedDailyEntry
// (lib/daily.ts) against in-memory fixtures: the Keystatic reader is replaced
// by tests/fakes/reader.ts, and the code under test runs unmodified.
//
// That nothing else lists the collections around these functions is enforced
// by the no-restricted-syntax rule in eslint.config.mjs; what the feeds and
// sitemap publish is tests/feeds.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { getPublishedPosts as GetPublishedPosts } from '@/lib/posts';
import type { getPublishedDailyEntries as GetPublishedDailyEntries } from '@/lib/daily';
import { stub } from '@/tests/alias-hook.mjs';
import { content } from '@/tests/fakes/reader';

type PostRecord = Awaited<ReturnType<typeof GetPublishedPosts>>[number];
type DailyRecord = Awaited<ReturnType<typeof GetPublishedDailyEntries>>[number];

stub('@/lib/reader', '@/tests/fakes/reader');
// Dynamic, not static: the stub has to be in place before these modules load.
const { getPublishedPost, getPublishedPosts } = await import('@/lib/posts');
const { getPublishedDailyEntry, getPublishedDailyEntries } = await import('@/lib/daily');

// publishedAt/date are typed `string` (isRequired in keystatic.config.ts), so
// "missing" is representable only as the empty string — which is exactly the
// falsy value the truthiness filters guard against.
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
  return {
    slug,
    entry: {
      slug,
      date,
      draft,
      content: async () => [],
    },
  };
}

function setPosts(records: PostRecord[]): void {
  content.posts = records;
}

function setDaily(records: DailyRecord[]): void {
  content.daily = records;
}

// --- getPublishedPosts -------------------------------------------------------

test('posts: draft: true is excluded even with publishedAt set', async () => {
  setPosts([post('live', '2025-01-01', false), post('secret', '2025-02-01', true)]);
  const slugs = (await getPublishedPosts()).map((p) => p.slug);
  assert.deepEqual(slugs, ['live']);
});

test('posts: empty publishedAt is excluded even when not a draft', async () => {
  setPosts([post('dated', '2025-01-01', false), post('undated', '', false)]);
  const slugs = (await getPublishedPosts()).map((p) => p.slug);
  assert.deepEqual(slugs, ['dated']);
});

test('posts: draft: false with publishedAt is included', async () => {
  setPosts([post('live', '2025-01-01', false)]);
  const slugs = (await getPublishedPosts()).map((p) => p.slug);
  assert.deepEqual(slugs, ['live']);
});

test('posts: nothing survives when everything is draft or undated', async () => {
  setPosts([post('a', '', false), post('b', '2025-01-01', true), post('c', '', true)]);
  assert.deepEqual(await getPublishedPosts(), []);
});

test('posts: sorted newest-first by publishedAt', async () => {
  setPosts([
    post('oldest', '2023-01-01', false),
    post('newest', '2025-05-05', false),
    post('middle', '2024-02-02', false),
  ]);
  const slugs = (await getPublishedPosts()).map((p) => p.slug);
  assert.deepEqual(slugs, ['newest', 'middle', 'oldest']);
});

test('posts: one post by slug is null when draft, undated or missing', async () => {
  setPosts([
    post('live', '2025-01-01', false),
    post('secret', '2025-02-01', true),
    post('undated', '', false),
  ]);
  assert.equal((await getPublishedPost('live'))?.title, 'Title for live');
  assert.equal(await getPublishedPost('secret'), null);
  assert.equal(await getPublishedPost('undated'), null);
  assert.equal(await getPublishedPost('nope'), null);
});

// --- getPublishedDailyEntries ------------------------------------------------

test('daily: draft: true is excluded even with date set', async () => {
  setDaily([
    daily('2025-01-01', '2025-01-01', false),
    daily('2025-01-02', '2025-01-02', true),
  ]);
  const slugs = (await getPublishedDailyEntries()).map((e) => e.slug);
  assert.deepEqual(slugs, ['2025-01-01']);
});

test('daily: empty date is excluded even when not a draft', async () => {
  setDaily([daily('dated', '2025-01-01', false), daily('undated', '', false)]);
  const slugs = (await getPublishedDailyEntries()).map((e) => e.slug);
  assert.deepEqual(slugs, ['dated']);
});

test('daily: sorted newest-first by date', async () => {
  setDaily([daily('old', '2024-03-03', false), daily('new', '2025-08-08', false)]);
  const slugs = (await getPublishedDailyEntries()).map((e) => e.slug);
  assert.deepEqual(slugs, ['new', 'old']);
});

test('daily: one entry by slug is null when draft, undated or missing', async () => {
  setDaily([
    daily('live', '2025-01-01', false),
    daily('secret', '2025-01-02', true),
    daily('undated', '', false),
  ]);
  assert.equal((await getPublishedDailyEntry('live'))?.date, '2025-01-01');
  assert.equal(await getPublishedDailyEntry('secret'), null);
  assert.equal(await getPublishedDailyEntry('undated'), null);
  assert.equal(await getPublishedDailyEntry('nope'), null);
});
