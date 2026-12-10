// The one mapping between a CMS image upload and the URL it is served from,
// shared by the production build (scripts/sync-images-to-r2.mjs) and the
// renderers (lib/renderers.tsx, coverImageUrl in lib/metadata.ts).
//
// Keystatic commits an upload to public/images/<dir>/<path> and writes
// `${site.assetsUrl}/i/<path>` into the content (keystatic.config.ts). The
// build uploads it to R2 as key `i/<path>`, converting PNG and JPEG to WebP,
// so a reference to the original file is served from the `.webp` key.
//
// Plain ESM so the Node build script can import it without a TS loader.
import { site } from '../site.config.mjs';

/** Directories under public/images that Keystatic uploads into. */
export const IMAGE_DIRS = ['posts', 'daily'];

const CONVERTED = /\.(png|jpe?g)$/i;
const CMS_PREFIX = `${site.assetsUrl}/i/`;

/**
 * True when the build converts this file to WebP before uploading it.
 * @param {string} path
 */
export function isConverted(path) {
  return CONVERTED.test(path);
}

/**
 * R2 key for the file at public/images/<dir>/<path>.
 * @param {string} path `/`-separated, relative to its IMAGE_DIRS directory
 */
export function imageKey(path) {
  return `i/${path.replace(CONVERTED, '.webp')}`;
}

/**
 * The path of a CMS upload under its IMAGE_DIRS directory, from a content
 * image reference (decoded, as Keystatic's reader returns it), or null when
 * the reference is not under the CMS prefix.
 * @param {string} src
 * @returns {string | null}
 */
export function cmsImagePath(src) {
  return src.startsWith(CMS_PREFIX) ? src.slice(CMS_PREFIX.length) : null;
}

/**
 * The URL a content image reference is served from. A reference under the
 * CMS prefix points at the key the build uploaded, percent-encoded per
 * segment; anything else is returned unchanged.
 * @param {string} src
 */
export function assetUrl(src) {
  const path = cmsImagePath(src);
  if (path === null) return src;
  const key = imageKey(path);
  return `${site.assetsUrl}/${key.split('/').map(encodeURIComponent).join('/')}`;
}
