#!/usr/bin/env node
/**
 * sync-images-to-r2.mjs
 *
 * Uploads every CMS image under public/images/{posts,daily}/ to the R2 assets
 * bucket, converting PNG/JPG/JPEG to upright WebP (quality 82, max 1600px
 * wide). Runs as `npm run images:sync` in every Vercel build, before
 * `next build`, so the renderer's dimension probe finds the object.
 *
 * First it checks every file with imageProblem (lib/asset-path.mjs, the same
 * rule the CMS fields apply): one file the site cannot show fails the build
 * before anything is uploaded. A preview build without R2 credentials then
 * converts every image without uploading (a dry run), so a broken image fails
 * the pull request instead of the production deploy.
 *
 * R2 key mapping (lib/asset-path.mjs, shared with the renderer):
 *   public/images/posts/slug/file.png → i/slug/file.webp
 *   public/images/daily/slug/file.gif → i/slug/file.gif
 *
 * Skips unchanged files without R2 credentials first: an object the public
 * asset host serves with an ETag equal to the md5 of what would be uploaded
 * is left alone, so a save that adds no image never needs the R2 key (a dead
 * key cannot block it). Only the rest go to R2, where an object whose
 * contenthash metadata or ETag matches is skipped too. Credentials are
 * required only when something needs uploading.
 * Sets immutable cache headers — Cloudflare serves from edge.
 *
 * Usage:
 *   node scripts/sync-images-to-r2.mjs          # upload new/changed files
 *   node scripts/sync-images-to-r2.mjs --dry     # check and convert only, no writes
 *
 * Env vars: R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME
 * (.env.local loaded automatically in local dev)
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { S3Client, PutObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import sharp from 'sharp';
import {
  IMAGE_DIRS,
  imageKey,
  imageProblem,
  isConverted,
  keyUrl,
} from '../lib/asset-path.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Content types of the files uploaded as they are; PNG and JPEG become WebP. */
const CONTENT_TYPES = {
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

/** How long the public check of one image may take before R2 decides. */
const PUBLIC_HEAD_TIMEOUT_MS = 10_000;

/** Files under `dir`, skipping names that start with "." (.DS_Store and the like). */
function walk(dir) {
  const r = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) r.push(...walk(full));
    else r.push(full);
  }
  return r;
}

/** Every upload as { absPath, key }. Missing directories contribute nothing. */
function findImages(root) {
  return IMAGE_DIRS.flatMap((dir) => {
    const base = path.join(root, 'public', 'images', dir);
    if (!fs.existsSync(base)) return [];
    return walk(base).map((absPath) => ({
      absPath,
      key: imageKey(path.relative(base, absPath).split(path.sep).join('/')),
    }));
  });
}

/** Copies .env.local values that `env` lacks (local dev only; Vercel has none). */
function loadEnvLocal(root, env) {
  const envPath = path.join(root, '.env.local');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
    const m = line.match(/^([A-Z0-9_]+)=(.+)$/);
    if (m && !env[m[1]]) env[m[1]] = m[2].trim().replace(/^(['"])(.*)\1$/, '$2');
  }
}

/**
 * True when the public asset host already serves `key` with these bytes: its
 * ETag (R2's md5 of a single-part upload) equals `hash`. Any error or other
 * answer is false, so the authenticated check decides; this check never fails
 * the build by itself.
 * @param {typeof fetch} fetchImpl
 * @param {string} key
 * @param {string} hash
 */
async function servedPublicly(fetchImpl, key, hash) {
  try {
    // A unique query string misses Cloudflare's cache, so the answer is R2's own:
    // a stale cached copy cannot hide a replaced or deleted object, and no
    // cached 404 is left on the URL the build's image probe reads next.
    const res = await fetchImpl(`${keyUrl(key)}?sync=${crypto.randomUUID()}`, {
      method: 'HEAD',
      signal: AbortSignal.timeout(PUBLIC_HEAD_TIMEOUT_MS),
    });
    return res.status === 200 && res.headers.get('etag')?.replaceAll('"', '') === hash;
  } catch {
    return false;
  }
}

/**
 * Returns the process exit code: 0 when skipped or every image is on the
 * asset host, 1 when a file cannot be published, an image needs uploading but
 * R2 credentials are missing (outside a preview build), or any conversion or
 * upload failed.
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   root?: string,
 *   dry?: boolean,
 *   client?: { send(command: unknown): Promise<any> },
 *   fetch?: typeof fetch,
 * }} [options] `client` replaces the R2 client and `fetch` the public
 *   asset-host check (tests).
 */
export async function main({
  env = process.env,
  root = ROOT,
  dry = process.argv.includes('--dry'),
  client,
  fetch: fetchImpl = globalThis.fetch,
} = {}) {
  const images = findImages(root).map((image) => ({
    ...image,
    bytes: fs.readFileSync(image.absPath),
  }));
  if (images.length === 0) {
    console.log('sync-images-to-r2: skipped (no images under public/images)');
    return 0;
  }

  const problems = images.flatMap(({ absPath, bytes }) => {
    const problem = imageProblem(path.basename(absPath), bytes);
    return problem ? [`✗ ${path.relative(root, absPath)}: ${problem}`] : [];
  });
  if (problems.length > 0) {
    for (const line of problems) console.error(line);
    console.error(
      `sync-images-to-r2: ${problems.length} file(s) cannot be published; nothing was uploaded.`
    );
    return 1;
  }

  loadEnvLocal(root, env);
  const { R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME } = env;
  const hasCredentials = Boolean(
    R2_ACCOUNT_ID && R2_ACCESS_KEY_ID && R2_SECRET_ACCESS_KEY && R2_BUCKET_NAME
  );
  if (!hasCredentials && env.VERCEL && env.VERCEL_ENV !== 'production') {
    console.log('sync-images-to-r2: dry run (preview build without R2 credentials)');
    dry = true;
  }

  let uploaded = 0,
    skipped = 0,
    failed = 0,
    collisions = 0;

  // posts/ and daily/ flatten into the same i/ namespace, so identical paths
  // across the two dirs would silently overwrite each other. Warn, never clobber.
  const seenKeys = new Map();
  /** Converted images the asset host does not serve yet: only these need R2. */
  const pending = [];

  for (const { absPath, key, bytes } of images) {
    const prevPath = seenKeys.get(key);
    if (prevPath) {
      console.warn(
        `⚠ COLLISION: ${key} ← both ${path.relative(root, prevPath)} and ${path.relative(root, absPath)} — keeping first, skipping second`
      );
      collisions++;
      continue;
    }
    seenKeys.set(key, absPath);

    try {
      const converted = isConverted(absPath);
      // failOn 'error': phone JPEGs often carry harmless decoder warnings,
      // which sharp's default ('warning') turns into a failed build.
      // autoOrient applies the EXIF orientation, so photos are not sideways.
      const buf = converted
        ? await sharp(bytes, { failOn: 'error' })
            .autoOrient()
            .resize({ width: 1600, withoutEnlargement: true })
            .webp({ quality: 82 })
            .toBuffer()
        : bytes;
      const contentType = converted
        ? 'image/webp'
        : CONTENT_TYPES[path.extname(absPath).toLowerCase()];
      const hash = crypto.createHash('md5').update(buf).digest('hex');

      if (dry) {
        console.log(`would upload: ${key}  (${(buf.length / 1024).toFixed(0)}KB)`);
        uploaded++;
        continue;
      }
      if (await servedPublicly(fetchImpl, key, hash)) {
        skipped++;
        continue;
      }
      pending.push({ key, buf, contentType, hash });
    } catch (e) {
      console.error(`✗ ${key}: ${e.message}`);
      failed++;
    }
  }

  if (pending.length > 0 && !hasCredentials) {
    console.error(
      `sync-images-to-r2: ${pending.length} image(s) to upload but R2 env vars are missing.`
    );
    return 1;
  }

  if (pending.length > 0) {
    const s3 =
      client ??
      new S3Client({
        region: 'auto',
        endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
        credentials: {
          accessKeyId: R2_ACCESS_KEY_ID,
          secretAccessKey: R2_SECRET_ACCESS_KEY,
        },
      });

    const existsOnR2 = async (key, contentHash) => {
      try {
        const res = await s3.send(
          new HeadObjectCommand({ Bucket: R2_BUCKET_NAME, Key: key })
        );
        // R2's ETag of a single-part upload is the md5 of its bytes, which
        // covers objects put without our contenthash metadata.
        return (
          res.Metadata?.contenthash === contentHash || res.ETag === `"${contentHash}"`
        );
      } catch {
        return false;
      }
    };

    for (const { key, buf, contentType, hash } of pending) {
      try {
        if (await existsOnR2(key, hash)) {
          skipped++;
          continue;
        }
        await s3.send(
          new PutObjectCommand({
            Bucket: R2_BUCKET_NAME,
            Key: key,
            Body: buf,
            ContentType: contentType,
            CacheControl: 'public, max-age=31536000, immutable',
            Metadata: { contenthash: hash },
          })
        );
        console.log(`✓ ${key}`);
        uploaded++;
      } catch (e) {
        console.error(`✗ ${key}: ${e.message}`);
        failed++;
      }
    }
  }

  console.log(
    `\nDone: ${uploaded} ${dry ? 'checked' : 'uploaded'}, ${skipped} skipped (unchanged), ${failed} failed, ${collisions} key collision(s).`
  );
  // Collisions warn but don't fail: one clashing filename shouldn't block a
  // deploy. Fix by renaming the source image.
  return failed > 0 ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
