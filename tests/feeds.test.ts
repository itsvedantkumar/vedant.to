// Covers what the RSS, JSON Feed and sitemap routes publish: live posts and
// daily entries only, titles escaped for XML, the site's own description, and
// no admin or unlisted pages. The Keystatic reader is stubbed via a module
// hook (same idiom as tests/draft-invariant.test.ts) so no fixture touches
// content/; the routes and lib code run unmodified.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import type { getPublishedPosts as GetPublishedPosts } from '@/lib/posts';
import type { getPublishedDailyEntries as GetPublishedDailyEntries } from '@/lib/daily';
import { SITE_DESCRIPTION, SITE_URL } from '@/lib/constants';

type PostRecord = Awaited<ReturnType<typeof GetPublishedPosts>>[number];
type DailyRecord = Awaited<ReturnType<typeof GetPublishedDailyEntries>>[number];

const readerStub =
  'data:text/javascript,' +
  encodeURIComponent(
    `const get = (key) => globalThis[key] ?? [];
     export const reader = {
       collections: {
         posts: { all: async () => get('__feedsPosts') },
         daily: { all: async () => get('__feedsDaily') },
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

// Imported after register() so the reader stub is in place when they load.
const { GET: rss } = await import('@/app/rss.xml/route');
const { GET: jsonFeed } = await import('@/app/feed.json/route');
const { GET: sitemap } = await import('@/app/sitemap.xml/route');
const { escapeXml } = await import('@/lib/feed-utils');

const body = async () => [{ type: 'paragraph', children: [{ text: 'Body words.' }] }];

function post(
  slug: string,
  title: string,
  publishedAt: string,
  draft: boolean
): PostRecord {
  return {
    slug,
    entry: {
      title,
      publishedAt,
      updatedAt: null,
      draft,
      excerpt: '',
      coverImage: null,
      content: body,
    },
  };
}

function daily(slug: string, date: string, draft: boolean): DailyRecord {
  return { slug, entry: { slug, date, draft, content: body } };
}

Reflect.set(globalThis, '__feedsPosts', [
  post('live', 'A & B <c>', '2025-03-01', false),
  post('older', 'Older', '2025-01-01', false),
  post('secret', 'Secret', '2025-04-01', true),
]);
Reflect.set(globalThis, '__feedsDaily', [
  daily('2-february-2025', '2025-02-02', false),
  daily('hidden-day', '2025-05-05', true),
]);

const ADMIN_PATHS = ['/keystatic', '/auth', '/whisper', '/api'];

test('rss.xml lists published items only, newest first, titles escaped', async () => {
  const res = await rss();
  assert.equal(res.headers.get('content-type'), 'application/rss+xml; charset=utf-8');
  const xml = await res.text();
  const links = [...xml.matchAll(/<item>[\s\S]*?<link>(.*?)<\/link>/g)].map((m) => m[1]);
  assert.deepEqual(links, [
    `${SITE_URL}/blog/live`,
    `${SITE_URL}/daily/2-february-2025`,
    `${SITE_URL}/blog/older`,
  ]);
  assert.match(xml, /<title>A &amp; B &lt;c&gt;<\/title>/);
  assert.ok(!xml.includes('A & B <c>'), 'raw title leaked into XML');
  for (const path of ADMIN_PATHS) assert.ok(!xml.includes(`${SITE_URL}${path}`), path);
});

test('rss.xml channel is described by the site description', async () => {
  const xml = await (await rss()).text();
  const channel = xml.slice(0, xml.indexOf('<item>'));
  assert.match(
    channel,
    new RegExp(`<description>${escapeXml(SITE_DESCRIPTION)}</description>`)
  );
});

test('feed.json is JSON Feed 1.1, newest first, no drafts', async () => {
  const res = await jsonFeed();
  assert.equal(res.headers.get('content-type'), 'application/feed+json; charset=utf-8');
  const feed = await res.json();
  assert.equal(feed.version, 'https://jsonfeed.org/version/1.1');
  assert.equal(feed.description, SITE_DESCRIPTION);
  assert.deepEqual(
    feed.items.map((i: { url: string }) => i.url),
    [
      `${SITE_URL}/blog/live`,
      `${SITE_URL}/daily/2-february-2025`,
      `${SITE_URL}/blog/older`,
    ]
  );
  assert.equal(feed.items[0].title, 'A & B <c>');
});

test('sitemap lists published entries and public pages, never drafts or admin routes', async () => {
  const xml = await (await sitemap()).text();
  const locs = [...xml.matchAll(/<loc>(.*?)<\/loc>/g)].map((m) => m[1]);
  for (const url of [
    SITE_URL,
    `${SITE_URL}/blog`,
    `${SITE_URL}/blog/live`,
    `${SITE_URL}/blog/older`,
    `${SITE_URL}/daily/2-february-2025`,
  ]) {
    assert.ok(locs.includes(url), `missing ${url}`);
  }
  for (const url of [`${SITE_URL}/blog/secret`, `${SITE_URL}/daily/hidden-day`]) {
    assert.ok(!locs.includes(url), `draft listed: ${url}`);
  }
  for (const path of ADMIN_PATHS) {
    assert.ok(!locs.some((l) => l.startsWith(`${SITE_URL}${path}`)), `${path} listed`);
  }
});
