/**
 * Serves the frozen archive of the previous (Framer-built) site.
 *
 *   /**            static assets (the rewritten HTML written by legacy-mirror)
 *   /fr-mirr/**    mirrored Framer runtime: JS chunks, fonts, images, CMS blobs
 *
 * The one piece of real logic here is `?range=`. Framer's CMS reader fetches
 * slices of a binary blob with its own query parameter, not an HTTP Range
 * header, and it rejects the response unless the status is 200 and the body is
 * exactly the concatenated slices:
 *
 *     if (res.status !== 200) throw Error(...)
 *     if (bytes.length !== expectedTotal) throw Error(...)
 *
 * So a 206 from R2's native range support does not work, and returning too many
 * bytes is worse than an error: the reader throws and the page renders blank.
 * Anything malformed therefore fails loudly with a 400.
 */

const MIRROR_PREFIX = '/fr-mirr/';
const RANGE_SPEC = /^\d+-\d+(,\d+-\d+)*$/;
const MAX_RANGES = 64;
const MAX_RANGE_BYTES = 8 * 1024 * 1024;
const IMMUTABLE = 'public, max-age=31536000, immutable';

// On every response, cached or not.
const SECURITY_HEADERS = {
  'strict-transport-security': 'max-age=63072000; includeSubDomains',
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'cross-origin-opener-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
};

// The archive is static HTML: no script runs, no form submits, and every
// image, font and audio file is served from this origin. The only third
// parties are the two embeds, framed by the pages that show them.
const PAGE_CSP = [
  "default-src 'none'",
  "script-src 'none'",
  "style-src 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "media-src 'self'",
  'frame-src https://www.youtube.com https://open.spotify.com',
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

// Anything else is never rendered as a document, so framing is all to deny.
const OTHER_CSP = "frame-ancestors 'none'";

// The archive duplicates writing that also lives on the main site; keep it
// out of the index rather than compete with it.
const PAGE_HEADERS = { 'x-robots-tag': 'noindex, nofollow' };

/** A copy of `res` with `extra`, the security headers and the CSP for its type set. */
function withHeaders(res, extra = {}) {
  const headers = new Headers(res.headers);
  for (const [key, value] of Object.entries({ ...extra, ...SECURITY_HEADERS })) {
    headers.set(key, value);
  }
  const html = (headers.get('content-type') ?? '').startsWith('text/html');
  headers.set('content-security-policy', html ? PAGE_CSP : OTHER_CSP);
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

const CONTENT_TYPES = {
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  css: 'text/css; charset=utf-8',
  woff2: 'font/woff2',
  woff: 'font/woff',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  avif: 'image/avif',
  ico: 'image/x-icon',
  framercms: 'application/octet-stream',
};

/**
 * Framer's icon loader asks for `House.js@0.0.57`, so the version suffix, not
 * the extension, ends up last. Strip it before the lookup or every icon module
 * is typed `application/octet-stream`, and a module served as octet-stream with
 * `nosniff` is refused by the browser: the import rejects and the icon silently
 * never renders.
 */
const contentType = (key) =>
  CONTENT_TYPES[
    key
      .replace(/@[\d.]+$/, '')
      .split('.')
      .pop()
      .toLowerCase()
  ] ?? 'application/octet-stream';

const bad = (message) =>
  new Response(message, { status: 400, headers: { 'content-type': 'text/plain' } });

/**
 * Inclusive `[from, to]` pairs of a `?range=`, in the order given, or null when
 * no file could answer it: not a list of ranges, too many, one backwards, or
 * more bytes than one answer holds or lies in the span to read.
 */
function parseRanges(spec) {
  if (!RANGE_SPEC.test(spec)) return null;
  const pairs = spec.split(',').map((p) => p.split('-').map(Number));
  if (pairs.length > MAX_RANGES) return null;
  let total = 0;
  let start = Infinity;
  let end = 0;
  for (const [from, to] of pairs) {
    if (!Number.isSafeInteger(to) || from > to) return null;
    total += to - from + 1;
    start = Math.min(start, from);
    end = Math.max(end, to + 1);
  }
  if (total > MAX_RANGE_BYTES || end - start > MAX_RANGE_BYTES) return null;
  return { pairs, total, start, end };
}

async function serveMirror(request, env, ctx, url) {
  const key = url.pathname.slice(1);
  if (!key || key.includes('..')) return bad('bad key');
  const spec = url.searchParams.get('range');
  const range = spec === null ? null : parseRanges(spec);
  if (spec !== null && !range) return bad('bad range');

  // Only the path and `range` decide the bytes; any other query parameter
  // (Framer's `?width=`, or junk), or another way to write the same numbers,
  // would otherwise force a fresh R2 read each.
  // Framer names these files by a hash of *its* content, and the mirror
  // rewrites that content under the same name, so the filename is not a
  // truthful cache key. MIRROR_VERSION is a digest of the mirror manifest, set
  // at deploy time, and folding it into the key is what makes a re-mirror
  // actually reach visitors. Without it the edge serves the pre-rewrite bytes
  // for a year, which is exactly how the Framer editor-bar leak survived its
  // own fix once already.
  const keyUrl = new URL(url.pathname, url.origin);
  if (range) {
    keyUrl.searchParams.set('range', range.pairs.map((p) => p.join('-')).join(','));
  }
  keyUrl.searchParams.set('__v', env.MIRROR_VERSION ?? '0');
  const cacheKey = new Request(keyUrl.toString(), { method: 'GET' });

  const cache = caches.default;
  const hit = await cache.match(cacheKey);
  if (hit) return hit;

  // A HEAD and a range need the size first; neither may read the file for it.
  const reading = request.method === 'GET';
  const object =
    range || !reading ? await env.MIRROR.head(key) : await env.MIRROR.get(key);
  if (!object) return new Response('not found', { status: 404 });
  // More bytes than the file has means ranges that overlap; no reader asks for those.
  if (range && (range.end > object.size || range.total > object.size)) {
    return bad('bad range');
  }

  let payload = reading ? object.body : null;
  if (reading && range) {
    const { start, end } = range;
    const part = await env.MIRROR.get(key, {
      range: { offset: start, length: end - start },
    });
    if (!part) return new Response('not found', { status: 404 });
    const body = new Uint8Array(await part.arrayBuffer());
    payload = new Uint8Array(range.total);
    let at = 0;
    for (const [from, to] of range.pairs) {
      payload.set(body.subarray(from - start, to + 1 - start), at);
      at += to - from + 1;
    }
  }

  const response = new Response(payload, {
    status: 200,
    headers: {
      // Computed from the key rather than read from R2: the uploader mistyped
      // the versioned icon modules the same way this Worker once did, so the
      // stored metadata is not trustworthy for them.
      'content-type': contentType(key),
      'content-length': String(range ? range.total : object.size),
      'cache-control': IMMUTABLE,
    },
  });
  if (reading) ctx.waitUntil(cache.put(cacheKey, response.clone()));
  return response;
}

export default {
  async fetch(request, env, ctx) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return withHeaders(
        new Response('method not allowed', {
          status: 405,
          headers: { allow: 'GET, HEAD' },
        })
      );
    }
    const url = new URL(request.url);
    // The API token cannot turn on the zone's "Always Use HTTPS", so the
    // upgrade happens here; it is why every request runs through the Worker.
    if (url.protocol === 'http:') {
      url.protocol = 'https:';
      return withHeaders(Response.redirect(url.toString(), 301));
    }
    // Mirror responses are cached without these headers and get them here, so
    // entries cached before they existed carry them too.
    if (url.pathname.startsWith(MIRROR_PREFIX))
      return withHeaders(await serveMirror(request, env, ctx, url));

    return withHeaders(await env.ASSETS.fetch(request), PAGE_HEADERS);
  },
};
