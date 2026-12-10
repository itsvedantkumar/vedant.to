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
 * The public URL of the R2 object `key`, percent-encoded per segment.
 * @param {string} key
 */
export function keyUrl(key) {
  return `${site.assetsUrl}/${key.split('/').map(encodeURIComponent).join('/')}`;
}

/**
 * The URL a content image reference is served from. A reference under the
 * CMS prefix points at the key the build uploaded; anything else is returned
 * unchanged.
 * @param {string} src
 */
export function assetUrl(src) {
  const path = cmsImagePath(src);
  return path === null ? src : keyUrl(imageKey(path));
}

/** Lower-case extensions of the image files the site can publish. */
export const PUBLISHABLE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'gif'];

const EXPORT_HINT =
  'Only PNG, JPEG, WebP and GIF images can be published. Export it as JPEG or PNG and add it again.';

/** @param {Uint8Array} b @param {number} at @param {string} ascii */
function hasAscii(b, at, ascii) {
  for (let i = 0; i < ascii.length; i++) {
    if (b[at + i] !== ascii.charCodeAt(i)) return false;
  }
  return true;
}

/**
 * Why an image file cannot be published, in words for the CMS and the build
 * log, or null when it can. The one rule shared by the CMS fields
 * (lib/cms-fields.mjs) and the build (scripts/sync-images-to-r2.mjs). The
 * bytes decide the format: a JPEG named .png is accepted, since sharp decodes
 * by content.
 * @param {string} filename
 * @param {Uint8Array} bytes
 * @returns {string | null}
 */
export function imageProblem(filename, bytes) {
  const dot = filename.lastIndexOf('.');
  const ext = dot === -1 ? '' : filename.slice(dot + 1).toLowerCase();
  if (ext === '') return `"${filename}" has no file extension. ${EXPORT_HINT}`;
  if (!PUBLISHABLE_EXTENSIONS.includes(ext)) {
    return `"${filename}" is a .${ext} file. ${EXPORT_HINT}`;
  }
  const image =
    (bytes[0] === 0x89 && hasAscii(bytes, 1, 'PNG')) ||
    (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) ||
    hasAscii(bytes, 0, 'GIF8') ||
    (hasAscii(bytes, 0, 'RIFF') && hasAscii(bytes, 8, 'WEBP'));
  if (image) return null;
  return `"${filename}" does not contain a PNG, JPEG, WebP or GIF image (it may be a renamed HEIC or a damaged file). Export it again as JPEG or PNG.`;
}
