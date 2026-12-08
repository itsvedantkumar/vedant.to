import { readdirSync } from 'node:fs';

import { escapeRegExp } from './scripts/regex.mjs';
import { assetsHost, site, siteHost } from './site.config.mjs';

const isProd = process.env.NODE_ENV === 'production';

// Next's dev-only react-refresh runtime evaluates code with eval(), so without
// this nothing hydrates under `npm run dev` — every client component is inert.
// Never emitted in production builds.
const DEV_EVAL = isProd ? '' : " 'unsafe-eval'";

// CSP for every public route. Static: it takes no per-request input, so it
// belongs in a build-time header rather than in the proxy, where producing it
// cost a function invocation on every page view, feed fetch and image request.
// /keystatic and /api/keystatic are excluded here and get a nonce-based policy
// from proxy.ts instead — two CSP headers on one response would be
// intersected by the browser and break the CMS.
const PUBLIC_CSP = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${DEV_EVAL}`,
  "style-src 'self' 'unsafe-inline'",
  `img-src 'self' blob: data: https://${assetsHost}`,
  "font-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');

// Same on the public site and the CMS: neither uses any of these features.
const PERMISSIONS_POLICY =
  'camera=(), microphone=(), geolocation=(), interest-cohort=(), browsing-topics=(), payment=(), usb=()';

// Framer slug -> the slug its post was migrated under.
const LEGACY_RENAMES = {
  'indian-food-chai-soft-power': 'indian-food-chai-and-soft-power',
  'religion-socially-accepted-cult-with-prolonged-brainwashing-imposition':
    'religion-socially-accepted-cult-with-prolonged-brainwashing-and-imposition',
};

const slugsIn = (dir, ext) =>
  readdirSync(new URL(dir, import.meta.url))
    .filter((f) => f.endsWith(ext))
    .map((f) => f.slice(0, -ext.length));

// path-to-regexp syntax, which a `source` must carry as literal text.
const literal = (path) => path.replace(/[()*+?:{}\\]/g, '\\$&');
// encodeURIComponent keeps ( ), which a destination would compile as a group.
const encodeSegment = (s) =>
  encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );

// Old Framer blog URLs. A post migrated under its old slug serves itself; a
// renamed one 308s to its new slug; every other one 307s to the archive, so
// the next build that finds it migrated drops the redirect.
function legacyRedirects() {
  const live = new Set(slugsIn('./content/posts/', '.mdoc'));
  const archived = slugsIn('./legacy/site/blog/', '.html').filter(
    (s) => !live.has(s) && !(s in LEGACY_RENAMES)
  );
  return [
    ...Object.entries(LEGACY_RENAMES).map(([from, to]) => ({
      source: `/blog/${from}`,
      destination: `/blog/${to}`,
      permanent: true,
    })),
    // Browsers send a non-ASCII slug percent-encoded; the decoded form covers
    // a router that matches after decoding. ASCII slugs have one form.
    ...archived.flatMap((s) =>
      [...new Set([encodeURIComponent(s), s])].map((form) => ({
        source: `/blog/${literal(form)}`,
        destination: `${site.legacyUrl}/blog/${encodeSegment(s)}`,
        permanent: false,
      }))
    ),
    { source: '/poetry', destination: `${site.legacyUrl}/poetry`, permanent: false },
    {
      source: '/poetry/:slug',
      destination: `${site.legacyUrl}/poetry/:slug`,
      permanent: false,
    },
  ];
}

/** @type {import('next').NextConfig} */
export default {
  // ZAP baseline flagged `x-powered-by: Next.js` on 404 responses. Nothing needs it.
  poweredByHeader: false,
  // Agent notes live in .omp/AGENTS.md; `next dev` must not write its own.
  agentRules: false,
  pageExtensions: ['ts', 'tsx'],
  // Force-include content files in serverless function bundles.
  // Vercel's NFT can't trace fs.readdir at runtime, so dynamic pages
  // (like /quotes) won't have content files without this.
  outputFileTracingIncludes: {
    '/(.*)?': ['./content/**/*'],
  },
  images: {
    remotePatterns: [{ protocol: 'https', hostname: assetsHost }],
  },
  async redirects() {
    return [
      // Production answers on the site host only; the *.vercel.app aliases of
      // a production deployment would otherwise serve a duplicate site.
      // Previews keep their own hosts.
      ...(process.env.VERCEL_ENV === 'production'
        ? [
            {
              source: '/:path*',
              missing: [{ type: 'host', value: escapeRegExp(siteHost) }],
              destination: `${site.url}/:path*`,
              permanent: true,
            },
          ]
        : []),
      {
        source: '/cal',
        destination: 'https://calendar.app.google/nB6tr8kyTD2mwkCa8',
        permanent: false,
      },
      {
        source: '/daily/7th-august-2026',
        destination: '/daily/7-august-2026',
        permanent: true,
      },
      ...legacyRedirects(),
    ];
  },
  // PostHog reverse proxy. instrumentation-client.ts sends to /ingest, which
  // lands here and is forwarded server-side, so the browser only ever talks
  // to this origin: connect-src 'self' covers it and ad blockers see nothing.
  skipTrailingSlashRedirect: true,
  async rewrites() {
    return [
      {
        source: '/ingest/static/:path*',
        destination: 'https://us-assets.i.posthog.com/static/:path*',
      },
      { source: '/ingest/:path*', destination: 'https://us.i.posthog.com/:path*' },
    ];
  },
  async headers() {
    // Public CSP is the static PUBLIC_CSP above. Only /keystatic and
    // /api/keystatic get a per-request policy, from proxy.ts, because
    // theirs carries a nonce (that route is force-dynamic, so a fresh nonce
    // every request is safe). Public routes stay on 'unsafe-inline' because
    // they're statically prerendered and a nonce baked into static HTML at
    // build time would never match a later request's — that was tried and
    // reverted once.
    // These are static headers applied on all envs (preview included).
    return [
      {
        // Same exclusions the proxy's matcher used to carry, so the set of
        // responses that carry a public CSP is unchanged: build output, the
        // favicon, /images and /.well-known never had one, and the two
        // keystatic prefixes get theirs from proxy.ts.
        source:
          '/((?!_next/static|_next/image|favicon\\.ico|images/|\\.well-known/|keystatic|api/keystatic).*)',
        headers: [{ key: 'Content-Security-Policy', value: PUBLIC_CSP }],
      },
      {
        source: '/keystatic(.*)',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
          { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Permissions-Policy', value: PERMISSIONS_POLICY },
          ...(isProd
            ? [
                {
                  key: 'Strict-Transport-Security',
                  value: 'max-age=63072000; includeSubDomains; preload',
                },
              ]
            : []),
        ],
      },
      {
        source: '/((?!keystatic).*)',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Permissions-Policy', value: PERMISSIONS_POLICY },
          ...(isProd
            ? [
                {
                  key: 'Strict-Transport-Security',
                  value: 'max-age=63072000; includeSubDomains; preload',
                },
              ]
            : []),
        ],
      },
    ];
  },
};
