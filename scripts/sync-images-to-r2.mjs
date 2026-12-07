#!/usr/bin/env node
/**
 * sync-images-to-r2.mjs
 *
 * Uploads every CMS image under public/images/{posts,daily}/ to the R2 assets
 * bucket, converting PNG/JPG/JPEG to WebP (quality 82, max 1600px wide).
 * Runs as `npm run images:sync` in the production Vercel build, before
 * `next build`, so the renderer's dimension probe finds the object.
 *
 * R2 key mapping (lib/asset-path.mjs, shared with the renderer):
 *   public/images/posts/slug/file.png → i/slug/file.webp
 *   public/images/daily/slug/file.gif → i/slug/file.gif
 *
 * Skips unchanged files by comparing content hash against R2 metadata.
 * Sets immutable cache headers — Cloudflare serves from edge.
 *
 * Usage:
 *   node scripts/sync-images-to-r2.mjs          # upload new/changed files
 *   node scripts/sync-images-to-r2.mjs --dry     # report only, no writes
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
import { IMAGE_DIRS, imageKey, isConverted } from '../lib/asset-path.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const CONTENT_TYPES = {
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.gif': 'image/gif',
};

function walk(dir) {
  const r = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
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
 * Returns the process exit code: 0 when skipped or every upload succeeded,
 * 1 when R2 credentials are missing or any upload failed.
 * @param {{ env?: Record<string, string | undefined>, root?: string, dry?: boolean }} [options]
 */
export async function main({
  env = process.env,
  root = ROOT,
  dry = process.argv.includes('--dry'),
} = {}) {
  if (env.VERCEL && env.VERCEL_ENV !== 'production') {
    console.log('sync-images-to-r2: skipped (not a production build)');
    return 0;
  }
  const images = findImages(root);
  if (images.length === 0) {
    console.log('sync-images-to-r2: skipped (no images under public/images)');
    return 0;
  }

  loadEnvLocal(root, env);
  const { R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME } = env;
  if (!R2_ACCOUNT_ID || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY || !R2_BUCKET_NAME) {
    console.error(
      `sync-images-to-r2: ${images.length} image(s) to upload but R2 env vars are missing.`
    );
    return 1;
  }

  const s3 = new S3Client({
    region: 'auto',
    endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY },
  });

  async function existsOnR2(key, contentHash) {
    try {
      const res = await s3.send(
        new HeadObjectCommand({ Bucket: R2_BUCKET_NAME, Key: key })
      );
      return res.Metadata?.contenthash === contentHash;
    } catch {
      return false;
    }
  }

  let uploaded = 0,
    skipped = 0,
    failed = 0,
    collisions = 0;

  // posts/ and daily/ flatten into the same i/ namespace, so identical paths
  // across the two dirs would silently overwrite each other. Warn, never clobber.
  const seenKeys = new Map();

  for (const { absPath, key } of images) {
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
      const buf = converted
        ? await sharp(absPath)
            .resize({ width: 1600, withoutEnlargement: true })
            .webp({ quality: 82 })
            .toBuffer()
        : fs.readFileSync(absPath);
      const contentType = converted
        ? 'image/webp'
        : (CONTENT_TYPES[path.extname(absPath).toLowerCase()] ??
          'application/octet-stream');
      const hash = crypto.createHash('md5').update(buf).digest('hex');

      if (dry) {
        console.log(`would upload: ${key}  (${(buf.length / 1024).toFixed(0)}KB)`);
        uploaded++;
        continue;
      }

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

  console.log(
    `\nDone: ${uploaded} uploaded, ${skipped} skipped (unchanged), ${failed} failed, ${collisions} key collision(s).`
  );
  // Collisions warn but don't fail: one clashing filename shouldn't block a
  // deploy. Fix by renaming the source image.
  return failed > 0 ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
