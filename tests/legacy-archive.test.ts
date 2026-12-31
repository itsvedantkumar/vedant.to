// Covers the static legacy archive (legacy/site, baked by
// scripts/legacy-static.mjs): every page still says exactly what it said with
// the Framer runtime in it, and none of them runs a script, takes input, or
// fetches from another origin on load. legacy/content-baseline.json holds the
// fingerprints of the pages from before the bake and the exact text each
// dictionary card resolved to.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  archivePages,
  extractContent,
  fingerprint,
  pageFile,
  parseAttributes,
  undoFills,
} from '../scripts/lib/legacy-content.mjs';
import { LEGACY_URL } from '@/lib/constants';

const SITE_DIR = fileURLToPath(new URL('../legacy/site/', import.meta.url));
const baseline = JSON.parse(
  readFileSync(new URL('../legacy/content-baseline.json', import.meta.url), 'utf8')
);
type Fill = { page: string };
const pages: string[] = archivePages(SITE_DIR);
const html = new Map(pages.map((p) => [p, readFileSync(SITE_DIR + p, 'utf8')]));

/** Hosts whose players are the content: the iframes on the homepage. */
const EMBED_HOSTS = ['www.youtube.com', 'open.spotify.com'];

const startTags = (src: string, name: string) =>
  [...src.matchAll(new RegExp(`<${name}\\b(?:"[^"]*"|'[^']*'|[^'">])*>`, 'g'))].map(
    (m) => ({ tag: m[0], attrs: parseAttributes(m[0]) as Record<string, string> })
  );

const isLocal = (url: string) =>
  url.startsWith('/') && !url.startsWith('//')
    ? true
    : url.startsWith('data:') || new URL(url).origin === LEGACY_URL;

test('the archive has the pages it had', () => {
  assert.deepEqual(pages, Object.keys(baseline.pages).sort());
});

test('every page carries the text, links, images, embeds, media and JSON-LD it had', () => {
  for (const page of pages) {
    const fills = baseline.fills.filter((f: Fill) => f.page === page);
    const content = undoFills(extractContent(html.get(page)!), fills);
    assert.deepEqual(fingerprint(content), baseline.pages[page], page);
  }
});

test('no page runs a script or takes input', () => {
  for (const [page, src] of html) {
    for (const { tag, attrs } of startTags(src, 'script')) {
      assert.equal(attrs.type, 'application/ld+json', `${page}: ${tag}`);
    }
    assert.doesNotMatch(src, /\son[a-z]+=/i, `${page}: inline event handler`);
    assert.doesNotMatch(src, /href="javascript:/i, `${page}: javascript: URL`);
    assert.deepEqual(startTags(src, 'form'), [], `${page}: form`);
    for (const { tag } of startTags(src, 'link')) {
      assert.doesNotMatch(
        tag,
        /rel="(?:modulepreload|preload|preconnect|dns-prefetch)"/,
        page
      );
    }
  }
});

test('nothing on a page loads from another origin but the two players', () => {
  for (const [page, src] of html) {
    for (const { tag, attrs } of startTags(src, 'img')) {
      for (const url of [
        attrs.src,
        ...(attrs.srcset ?? '').split(',').map((s) => s.trim().split(' ')[0]),
      ]) {
        if (url) assert.ok(isLocal(url), `${page}: ${tag}`);
      }
    }
    for (const name of ['source', 'audio', 'video']) {
      for (const { tag, attrs } of startTags(src, name)) {
        if (attrs.src) assert.ok(isLocal(attrs.src), `${page}: ${tag}`);
      }
    }
    for (const { tag, attrs } of startTags(src, 'link')) {
      if (/\b(?:stylesheet|icon|apple-touch-icon|manifest)\b/.test(attrs.rel ?? '')) {
        assert.ok(isLocal(attrs.href), `${page}: ${tag}`);
      }
    }
    for (const { tag, attrs } of startTags(src, 'iframe')) {
      assert.ok(EMBED_HOSTS.includes(new URL(attrs.src).host), `${page}: ${tag}`);
    }
    for (const m of src.matchAll(/url\(\s*["']?([^"')]+)/g)) {
      if (!m[1].startsWith('#')) assert.ok(isLocal(m[1]), `${page}: url(${m[1]})`);
    }
  }
});

test('every clip a page plays is in the archive', () => {
  for (const [page, src] of html) {
    for (const { attrs } of startTags(src, 'source')) {
      if (attrs.src?.startsWith('/')) {
        assert.ok(existsSync(SITE_DIR + attrs.src.slice(1)), `${page}: ${attrs.src}`);
      }
    }
  }
});

test('pageFile: a page’s file is always inside the archive', () => {
  const dir = join('/tmp', 'legacy', 'site');
  assert.equal(pageFile(dir, '/'), join(dir, 'index.html'));
  assert.equal(pageFile(dir, '/blog/a-post'), join(dir, 'blog', 'a-post.html'));
  assert.equal(pageFile(dir, '/blog/'), join(dir, 'blog.html'));
  assert.equal(pageFile(dir, '/a/../b'), join(dir, 'b.html'));
  for (const route of ['/../x', '/../../x/y', '/a/../../site-2/x', '/..\\x', '//../x']) {
    assert.throws(() => pageFile(dir, route), /outside the archive/, route);
  }
});

test('extractContent reads text, not script, style or form bodies', () => {
  const c = extractContent(
    '<title>T &amp; U</title><style>p{}</style><script>if(a<b)x="</div>"</script>' +
      '<p>One\n  <b>two</b></p><script type="application/ld+json"> {"a":1} </script>' +
      '<form><textarea>Message</textarea><button>Send</button></form>' +
      '<a href="/x?a=1&amp;b=2">l</a><img src="/i.png" srcset="/i.png 1x"><iframe src="/e">' +
      '</iframe><audio><source src="/s.mp3"></audio>'
  );
  assert.equal(c.text, 'T & U One two l');
  assert.deepEqual(c.links, ['/x?a=1&b=2']);
  assert.deepEqual(c.images, ['/i.png', '/i.png 1x']);
  assert.deepEqual(c.embeds, ['/e']);
  assert.deepEqual(c.media, ['/s.mp3']);
  assert.deepEqual(c.jsonLd, ['{"a":1}']);
});

const NO_ENTRIES = { links: 0, images: 0, embeds: 0, media: 0, jsonLd: 0 };

test('undoFills swaps a resolved card back and refuses one that is not there', () => {
  const fill = {
    page: 'p',
    index: { ...NO_ENTRIES, media: 1 },
    before: extractContent('<p>No definition found for <strong>X</strong>.</p>'),
    after: extractContent(
      '<span>ex</span><audio><source src="/a.mp3"></audio><p>noun</p>'
    ),
  };
  const page = extractContent(
    '<audio src="/0.mp3"></audio><p>a</p><span>ex</span><audio><source src="/a.mp3"></audio>' +
      '<p>noun</p><p>b</p>'
  );
  const undone = undoFills(page, [fill]);
  assert.equal(undone.text, 'a No definition found for X . b');
  assert.deepEqual(undone.media, ['/0.mp3']);
  assert.throws(() => undoFills(extractContent('<p>a</p>'), [fill]), /not on the page/);
});

test('undoFills puts a removed facade image back where it stood', () => {
  const fill = {
    page: 'p',
    index: { ...NO_ENTRIES, images: 1 },
    before: extractContent('<img src="/thumb.webp"><iframe src="/v"></iframe>'),
    after: extractContent('<iframe src="/v"></iframe>'),
  };
  const page = extractContent(
    '<img src="/a.png"><iframe src="/v"></iframe><img src="/b.png">'
  );
  assert.deepEqual(undoFills(page, [fill]).images, ['/a.png', '/thumb.webp', '/b.png']);
  assert.throws(
    () => undoFills(extractContent('<img src="/a.png"><img src="/b.png">'), [fill]),
    /filled embeds not found/
  );
});
