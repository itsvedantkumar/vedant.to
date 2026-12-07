// Covers the contract between the build's R2 upload and the URLs the site
// renders: Keystatic commits an upload to public/images/{posts,daily}/<path>
// and writes `<assets url>/i/<path>` into the content; the build uploads it
// (PNG/JPEG converted to WebP) and the page must request exactly that key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { coverImageUrl } from '@/lib/metadata';
import { site } from '@/site.config.mjs';
import { main } from '@/scripts/sync-images-to-r2.mjs';

test('a .png cover on the asset host is served as .webp', () => {
  assert.equal(
    coverImageUrl(`${site.assetsUrl}/i/a-post/cover.png`),
    `${site.assetsUrl}/i/a-post/cover.webp`
  );
  assert.equal(
    coverImageUrl(`${site.assetsUrl}/i/a-post/cover.JPEG`),
    `${site.assetsUrl}/i/a-post/cover.webp`
  );
});

test('live .webp and .gif asset URLs and other hosts are unchanged', () => {
  for (const url of [
    `${site.assetsUrl}/i/a-post/coverImage.webp`,
    `${site.assetsUrl}/i/a-post/anim.gif`,
    'https://example.com/i/a.png',
  ]) {
    assert.equal(coverImageUrl(url), url);
  }
});

test('for spaces, capitals and non-ASCII names the rendered URL decodes to the uploaded key', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'asset-url-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const png = await sharp({
    create: { width: 2, height: 2, channels: 3, background: '#000' },
  })
    .png()
    .toBuffer();
  const uploads = [
    ['posts', 'a-post', 'My Photo.PNG'],
    ['posts', 'a-post', 'Café Ünïcode 写真.jpg'],
    ['posts', 'a-post', 'Two  Spaces.jpeg'],
    ['posts', 'a-post', 'Anim Loop.gif'],
    ['daily', '2026-06-07', 'Daily Shot.png'],
  ];
  for (const [dir, slug, name] of uploads) {
    mkdirSync(join(root, 'public', 'images', dir, slug), { recursive: true });
    writeFileSync(join(root, 'public', 'images', dir, slug, name), png);
  }

  const logs: string[] = [];
  t.mock.method(console, 'log', (line: string) => void logs.push(line));
  const env = {
    R2_ACCOUNT_ID: 'acct',
    R2_ACCESS_KEY_ID: 'key',
    R2_SECRET_ACCESS_KEY: 'secret',
    R2_BUCKET_NAME: 'bucket',
  };
  assert.equal(await main({ env, root, dry: true }), 0);
  const keys = logs.flatMap((l) => l.match(/^would upload: (.+?) {2}\(/)?.[1] ?? []);
  assert.equal(keys.length, uploads.length);

  for (const [, slug, name] of uploads) {
    // Keystatic's reader hands the renderer the decoded reference.
    const rendered = coverImageUrl(`${site.assetsUrl}/i/${slug}/${name}`);
    assert.ok(rendered);
    const url = new URL(rendered);
    assert.equal(url.origin, site.assetsUrl);
    assert.ok(
      keys.includes(decodeURIComponent(url.pathname.slice(1))),
      `${rendered} does not decode to any of ${keys.join(', ')}`
    );
  }
});
