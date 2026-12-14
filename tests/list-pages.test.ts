// Covers the dated lists on the home page, /blog and /daily: every row is the
// same row (short date column, then the title or a one-line preview), and
// /daily shows each entry's preview. The Keystatic reader is replaced by
// tests/fakes/reader.ts, so the pages render in-memory fixtures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { stub } from '@/tests/alias-hook.mjs';
import { content } from '@/tests/fakes/reader';

stub('@/lib/reader', '@/tests/fakes/reader');
// Dynamic, not static: the stub has to be in place before the pages load.
const { default: Home } = await import('@/app/(site)/page');
const { default: BlogPage } = await import('@/app/(site)/blog/page');
const { default: DailyPage } = await import('@/app/(site)/daily/page');

function paragraph(text: string) {
  return [{ type: 'paragraph', children: [{ text }] }];
}

function daily(slug: string, date: string, doc: unknown[]) {
  return { slug, entry: { slug, date, draft: false, content: async () => doc } };
}

function post(slug: string, publishedAt: string) {
  return {
    slug,
    entry: {
      title: `Title for ${slug}`,
      publishedAt,
      updatedAt: null,
      draft: false,
      excerpt: '',
      coverImage: null,
      content: async () => [],
    },
  };
}

const DAILY = [
  daily('short', '2026-11-07', paragraph('Two words')),
  daily('blank', '2026-11-06', []),
  daily('long', '2026-11-08', paragraph('one two three four five six seven eight')),
];
const POSTS = [post('first', '2026-10-01'), post('second', '2026-10-02')];

type Row = { href: string; link: string; spans: { cls: string; text: string }[] };

/** Every dated row link in `html`: its href, its class and its two spans. */
function rows(html: string, prefix: string): Row[] {
  const found: Row[] = [];
  const re = new RegExp(`<a [^>]*href="(${prefix}/[^"]+)"[^>]*>(.*?)</a>`, 'gs');
  for (const [tag, href, inner] of html.matchAll(re)) {
    const link = tag.match(/class="([^"]*)"/)?.[1] ?? '';
    const spans = [...inner.matchAll(/<span class="([^"]*)">([\s\S]*?)<\/span>/g)].map(
      ([, cls, text]) => ({ cls, text })
    );
    found.push({ href, link, spans });
  }
  return found;
}

async function render(page: () => Promise<React.ReactElement>): Promise<string> {
  return renderToStaticMarkup(await page());
}

test('/daily: each row shows the short date then a one-line preview', async () => {
  content.daily = DAILY;
  const list = rows(await render(DailyPage), '/daily');
  assert.deepEqual(
    list.map((r) => [r.href, r.spans.map((s) => s.text)]),
    [
      ['/daily/long', ['Nov 8, 2026', 'one two three four five six…']],
      ['/daily/short', ['Nov 7, 2026', 'Two words']],
      ['/daily/blank', ['Nov 6, 2026', 'November 6, 2026']],
    ]
  );
  for (const row of list) assert.ok(row.spans[1].cls.split(' ').includes('truncate'));
});

test('/daily with no entries says so and links none', async () => {
  content.daily = [];
  const html = await render(DailyPage);
  assert.match(html, /No entries yet\./);
  assert.doesNotMatch(html, /href="\/daily\//);
});

test('home, /blog and /daily rows share one look', async () => {
  content.daily = DAILY;
  content.posts = POSTS;
  const home = await render(Home);
  const all = [
    ...rows(home, '/blog'),
    ...rows(home, '/daily'),
    ...rows(await render(BlogPage), '/blog'),
    ...rows(await render(DailyPage), '/daily'),
  ];
  assert.equal(all.length, 2 + 3 + 2 + 3);
  const one = (values: string[]) => new Set(values).size;
  const title = (cls: string) =>
    cls
      .split(' ')
      .filter((c) => c !== 'truncate' && c !== 'min-w-0')
      .join(' ');
  assert.equal(one(all.map((r) => r.link)), 1, 'link class');
  assert.equal(one(all.map((r) => r.spans[0].cls)), 1, 'date class');
  assert.equal(one(all.map((r) => title(r.spans[1].cls))), 1, 'title class');

  const homeDaily = rows(home, '/daily')[0];
  const dailyRow = rows(await render(DailyPage), '/daily')[0];
  assert.deepEqual(
    [homeDaily.link, ...homeDaily.spans.map((s) => s.cls)],
    [dailyRow.link, ...dailyRow.spans.map((s) => s.cls)]
  );
});
