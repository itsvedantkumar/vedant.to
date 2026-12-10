// Covers when and how scripts/sync-images-to-r2.mjs runs in the build: it
// refuses any file the site cannot show before uploading anything, dry-runs
// the conversion on preview builds without R2 credentials, converts PNG and
// JPEG to upright WebP, and skips objects R2 already holds. Each case runs
// main() against a temp root with a fake R2 client, so no real public/images,
// .env.local or R2 is involved.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import sharp from 'sharp';
import { main } from '@/scripts/sync-images-to-r2.mjs';

const CREDENTIALS = {
  R2_ACCOUNT_ID: 'account',
  R2_ACCESS_KEY_ID: 'key',
  R2_SECRET_ACCESS_KEY: 'secret',
  R2_BUCKET_NAME: 'bucket',
};
const PRODUCTION = { VERCEL: '1', VERCEL_ENV: 'production' };
const PREVIEW = { VERCEL: '1', VERCEL_ENV: 'preview' };

const pixels = (width: number, height: number) =>
  sharp({
    create: { width, height, channels: 3, background: { r: 200, g: 40, b: 40 } },
  });

const PNG = await pixels(4, 4).png().toBuffer();
const WEBP = await pixels(4, 4).webp().toBuffer();
// 40×20 pixels, shown rotated 90° clockwise (EXIF orientation 6), as a phone
// held upright writes it.
const SIDEWAYS_JPEG = await pixels(40, 20)
  .jpeg()
  .withMetadata({ orientation: 6 })
  .toBuffer();

/** Writes `files` (path under public/images/posts → bytes) into a temp root. */
function tempRoot(t: TestContext, files: Record<string, Uint8Array | string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sync-images-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [rel, bytes] of Object.entries(files)) {
    const file = join(root, 'public', 'images', 'posts', rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes);
  }
  return root;
}

function captureOutput(t: TestContext): string[] {
  const lines: string[] = [];
  const push = (...args: unknown[]) => void lines.push(args.join(' '));
  t.mock.method(console, 'log', push);
  t.mock.method(console, 'warn', push);
  t.mock.method(console, 'error', push);
  return lines;
}

type Sent = { name: string; input: Record<string, unknown> };

/** An R2 stand-in: HeadObject answers from `existing` (key → ETag), else 404. */
function fakeR2(existing: Record<string, string> = {}) {
  const sent: Sent[] = [];
  return {
    sent,
    puts: () => sent.filter((c) => c.name === 'PutObjectCommand'),
    async send(command: {
      constructor: { name: string };
      input: Record<string, unknown>;
    }) {
      sent.push({ name: command.constructor.name, input: command.input });
      if (command.constructor.name === 'HeadObjectCommand') {
        const etag = existing[command.input.Key as string];
        if (etag === undefined)
          throw Object.assign(new Error('NotFound'), { name: 'NotFound' });
        return { ETag: etag, Metadata: {} };
      }
      return {};
    },
  };
}

test('a production build without public/images skips the sync', async (t) => {
  const root = tempRoot(t);
  const out = captureOutput(t);
  const code = await main({ env: { ...PRODUCTION }, root });
  assert.equal(code, 0);
  assert.match(out.join('\n'), /skipped/);
});

test('a production build with images but no R2 credentials fails', async (t) => {
  const root = tempRoot(t, { 'a-post/photo.png': PNG });
  const out = captureOutput(t);
  const code = await main({ env: { ...PRODUCTION }, root });
  assert.equal(code, 1);
  assert.match(out.join('\n'), /R2/);
});

test('a .DS_Store file alone counts as no images', async (t) => {
  const root = tempRoot(t, { '.DS_Store': 'finder', 'a-post/.DS_Store': 'finder' });
  const out = captureOutput(t);
  const code = await main({ env: { ...PRODUCTION }, root });
  assert.equal(code, 0);
  assert.match(out.join('\n'), /skipped \(no images/);
});

test('a HEIC file fails the build before anything is uploaded, and is named', async (t) => {
  const root = tempRoot(t, { 'a-post/photo.png': PNG, 'a-post/IMG_1.HEIC': 'heic' });
  const out = captureOutput(t);
  const r2 = fakeR2();
  const code = await main({ env: { ...PRODUCTION, ...CREDENTIALS }, root, client: r2 });
  assert.equal(code, 1);
  assert.equal(r2.sent.length, 0);
  assert.match(out.join('\n'), /public\/images\/posts\/a-post\/IMG_1\.HEIC/);
  assert.match(out.join('\n'), /Only PNG, JPEG, WebP and GIF/);
});

test('a .jpg file that is not an image fails the build', async (t) => {
  const root = tempRoot(t, { 'a-post/photo.jpg': 'not an image at all' });
  const out = captureOutput(t);
  const r2 = fakeR2();
  const code = await main({ env: { ...PRODUCTION, ...CREDENTIALS }, root, client: r2 });
  assert.equal(code, 1);
  assert.equal(r2.sent.length, 0);
  assert.match(out.join('\n'), /photo\.jpg" does not contain a PNG, JPEG, WebP or GIF/);
});

test('a preview build without credentials converts every image and uploads nothing', async (t) => {
  const root = tempRoot(t, { 'a-post/photo.png': PNG, 'a-post/IMG_1.HEIC': 'heic' });
  const out = captureOutput(t);
  assert.equal(await main({ env: { ...PREVIEW }, root, client: fakeR2() }), 1);
  assert.match(out.join('\n'), /IMG_1\.HEIC/);

  rmSync(join(root, 'public/images/posts/a-post/IMG_1.HEIC'));
  const r2 = fakeR2();
  const code = await main({ env: { ...PREVIEW }, root, client: r2 });
  assert.equal(code, 0);
  assert.equal(r2.sent.length, 0);
  assert.match(out.join('\n'), /dry run \(preview build without R2 credentials\)/);
  assert.match(out.join('\n'), /i\/a-post\/photo\.webp/);
});

test('a preview build with credentials uploads', async (t) => {
  const root = tempRoot(t, { 'a-post/photo.png': PNG });
  captureOutput(t);
  const r2 = fakeR2();
  const code = await main({ env: { ...PREVIEW, ...CREDENTIALS }, root, client: r2 });
  assert.equal(code, 0);
  assert.equal(r2.puts().length, 1);
});

test('a new PNG is put as WebP under i/<slug>/', async (t) => {
  const root = tempRoot(t, { 'a-post/My Photo.png': PNG });
  captureOutput(t);
  const r2 = fakeR2();
  const code = await main({ env: { ...PRODUCTION, ...CREDENTIALS }, root, client: r2 });
  assert.equal(code, 0);
  const [put] = r2.puts();
  assert.equal(put.input.Key, 'i/a-post/My Photo.webp');
  assert.equal(put.input.ContentType, 'image/webp');
  assert.equal(put.input.Bucket, 'bucket');
  assert.equal((await sharp(put.input.Body as Buffer).metadata()).format, 'webp');
});

test('an object whose ETag already equals the md5 is not put again', async (t) => {
  const root = tempRoot(t, { 'a-post/image.webp': WEBP });
  captureOutput(t);
  const md5 = createHash('md5').update(WEBP).digest('hex');
  const r2 = fakeR2({ 'i/a-post/image.webp': `"${md5}"` });
  const code = await main({ env: { ...PRODUCTION, ...CREDENTIALS }, root, client: r2 });
  assert.equal(code, 0);
  assert.equal(r2.puts().length, 0);
});

test('a phone JPEG with EXIF orientation 6 is uploaded upright', async (t) => {
  const root = tempRoot(t, { 'a-post/phone.jpg': SIDEWAYS_JPEG });
  captureOutput(t);
  const r2 = fakeR2();
  const code = await main({ env: { ...PRODUCTION, ...CREDENTIALS }, root, client: r2 });
  assert.equal(code, 0);
  const [put] = r2.puts();
  const { width, height } = await sharp(put.input.Body as Buffer).metadata();
  assert.deepEqual({ width, height }, { width: 20, height: 40 });
});
