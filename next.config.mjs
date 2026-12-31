import { DIARY_REFERRER, DIARY_ROBOTS, diaryHostPattern } from './lib/diary/headers.mjs';
import { contentRedirectsIn } from './lib/legacy-redirects.mjs';
import { escapeRegExp } from './scripts/regex.mjs';
import { adminHost, assetsHost, diaryHost, site, siteHost } from './site.config.mjs';

// The diary's hosts (docs/diary.md). Its responses carry none of the public
// site's static headers: proxy.ts gives them a nonce CSP and no-store, and the
// last rule below adds the rest. Two CSP headers on one response would be
// intersected by the browser and break the nonce policy.
const DIARY_HOSTS = [{ type: 'host', value: diaryHostPattern(diaryHost) }];

// The admin host (docs/admin.md), production only in effect: proxy.ts serves
// it only there. Like the diary's, its CSP comes from proxy.ts, so none of the
// rules that carry a static CSP or the public site's set may apply to it.
const ADMIN_HOSTS = [{ type: 'host', value: escapeRegExp(adminHost) }];

// Every host with its own header set, kept out of the public site's rules.
const OWN_HEADER_HOSTS = [...DIARY_HOSTS, ...ADMIN_HOSTS];

const isProd = process.env.NODE_ENV === 'production';

// Next's dev-only react-refresh runtime evaluates code with eval(), so without
// this nothing hydrates under `npm run dev` — every client component is inert.
// Never emitted in production builds.
const DEV_EVAL = isProd ? '' : " 'unsafe-eval'";

// CSP for every public route. Static: it takes no per-request input, so it
// belongs in a build-time header rather than in the proxy, where producing it
// cost a function invocation on every page view, feed fetch and image request.
// /keystatic, /dashboard and their APIs are excluded here and get a nonce-based
// policy from proxy.ts instead — two CSP headers on one response would be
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

// The diary host alone: its /record page records video from this origin.
const DIARY_PERMISSIONS_POLICY =
  'camera=(self), microphone=(self), geolocation=(), interest-cohort=(), browsing-topics=(), payment=(), usb=()';

// Every path posthog-js (1.456.2) sends to on the API host, beyond the
// /static/ scripts, as a path-to-regexp pattern. In node_modules/posthog-js/lib/src
// (and @posthog/browser-common/dist, its shared code):
// - `e/`: events, exceptions, web vitals, heatmaps and dead clicks
//   (posthog-core.js:361, sent at :1794; entrypoints/exception-autocapture.js:258
//   and extensions/web-vitals/index.js:114 capture through it);
// - `i/v0/e/`: the events endpoint PostHog's remote config names
//   (posthog-core.js:1168), kept should that config ever reach the script
//   unfiltered;
// - `flags/`: feature flags (@posthog/browser-common feature-flags.js:1081);
// - `s/`: session replay (extensions/replay/external/lazy-loaded-session-recorder.js:115,
//   sent at :2386);
// - `i/v1/logs`: console logs, when the remote config turns them on
//   (@posthog/browser-common logs.js:393, :449);
// - `i/v1/metrics`: the SDK's metrics (posthog-metrics.js:24, sent at :231);
// - `array/<token>/config.js`: the config script, for site apps
//   (entrypoints/external-scripts-loader.js:175), for the site's own project
//   only, as app/mx/array/[token]/config; none without a project.
// Not forwarded: surveys, early access, product tours, web experiments,
// conversations and site apps (all under /api/), which this site turns off or
// never enables.
function posthogPaths() {
  const key = process.env.NEXT_PUBLIC_POSTHOG_KEY;
  const events = 'e/|i/v0/e/|flags/|s/|i/v1/logs|i/v1/metrics';
  return key ? `${events}|array/${escapeRegExp(key)}/config\\.js` : events;
}

// Production only: a local `next start` over http must not pin localhost to https.
const HSTS = isProd
  ? [
      {
        key: 'Strict-Transport-Security',
        value: 'max-age=63072000; includeSubDomains; preload',
      },
    ]
  : [];

/** @type {import('next').NextConfig} */
export default {
  // ZAP baseline flagged `x-powered-by: Next.js` on 404 responses. Nothing needs it.
  poweredByHeader: false,
  // Agent notes live in .omp/AGENTS.md; `next dev` must not write its own.
  agentRules: false,
  pageExtensions: ['ts', 'tsx'],
  // Always a build-time literal, so with the consent switch off (lib/consent.ts)
  // the bundler drops the banner: an unset NEXT_PUBLIC_* is never inlined.
  env: {
    NEXT_PUBLIC_ANALYTICS_CONSENT: process.env.NEXT_PUBLIC_ANALYTICS_CONSENT ?? 'off',
  },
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
              // The diary and the admin host are their own production hosts,
              // not stray aliases.
              missing: [
                { type: 'host', value: escapeRegExp(siteHost) },
                { type: 'host', value: escapeRegExp(diaryHost) },
                ...ADMIN_HOSTS,
              ],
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
      ...contentRedirectsIn(new URL('./', import.meta.url), site.legacyUrl),
    ];
  },
  // PostHog reverse proxy. instrumentation-client.ts sends to /mx, which lands
  // here and is forwarded server-side, so the browser only ever talks to this
  // origin: connect-src 'self' covers it. A short prefix of our own, because
  // tracker lists name PostHog's usual /ingest paths. Only the paths
  // posthog-js sends to are forwarded (posthogPaths); anything else under
  // /mx, such as PostHog's own /api, is a 404 here, not an open relay.
  // proxy.ts takes the cookies off first.
  skipTrailingSlashRedirect: true,
  async rewrites() {
    return {
      // The diary's pages live at the internal routes /diary and
      // /diary/record; on its host, `/` and `/record` are those pages. A
      // config rewrite, not one from proxy.ts: Next treats a
      // proxy rewrite as external whenever the URL the proxy sees differs
      // from the one the server resolves against (on Vercel builds it trusts
      // the Host header and https), and an external rewrite loses the host.
      // The admin host's `/` is the dashboard home, the same way.
      beforeFiles: [
        { source: '/', has: DIARY_HOSTS, destination: '/diary' },
        { source: '/record', has: DIARY_HOSTS, destination: '/diary/record' },
        { source: '/', has: ADMIN_HOSTS, destination: '/dashboard' },
      ],
      afterFiles: [
        {
          source: '/mx/static/:path*',
          destination: 'https://us-assets.i.posthog.com/static/:path*',
          // PostHog never loads on the diary or the admin host; its proxy
          // does not exist there.
          missing: OWN_HEADER_HOSTS,
        },
        {
          // Not the remote config's JSON, which app/mx/array/[token]/config
          // serves: these rewrites are tried before dynamic routes, so the
          // route is only reached when no rewrite takes its path.
          source: `/mx/:path(${posthogPaths()})`,
          destination: 'https://us.i.posthog.com/:path',
          missing: OWN_HEADER_HOSTS,
        },
      ],
    };
  },
  async headers() {
    // Public CSP is the static PUBLIC_CSP above. Only /keystatic, /dashboard
    // and their APIs get a per-request policy, from proxy.ts, because
    // theirs carries a nonce (those routes are force-dynamic, so a fresh nonce
    // every request is safe). Public routes stay on 'unsafe-inline' because
    // they're statically prerendered and a nonce baked into static HTML at
    // build time would never match a later request's — that was tried and
    // reverted once.
    // These are static headers applied on all envs (preview included).
    return [
      {
        // Same exclusions the proxy's matcher used to carry, so the set of
        // responses that carry a public CSP is unchanged: build output, the
        // favicon, /images and /.well-known never had one, and the keystatic
        // and dashboard prefixes get theirs from proxy.ts.
        source:
          '/((?!_next/static|_next/image|favicon\\.ico|images/|\\.well-known/|keystatic|api/keystatic|dashboard(?:/|$)|api/dashboard(?:/|$)).*)',
        headers: [{ key: 'Content-Security-Policy', value: PUBLIC_CSP }],
        missing: OWN_HEADER_HOSTS,
      },
      {
        source: '/keystatic(.*)',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
          { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Permissions-Policy', value: PERMISSIONS_POLICY },
          ...HSTS,
        ],
        missing: OWN_HEADER_HOSTS,
      },
      {
        // The dashboard falls under this rule too: it is never framed, so DENY.
        source: '/((?!keystatic).*)',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'Permissions-Policy', value: PERMISSIONS_POLICY },
          ...HSTS,
        ],
        missing: OWN_HEADER_HOSTS,
      },
      {
        // The admin host: off the record, framed only by itself (Keystatic),
        // and it tells no other site which admin page a link came from.
        source: '/:path*',
        has: ADMIN_HOSTS,
        headers: [
          { key: 'X-Robots-Tag', value: 'noindex, nofollow' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'SAMEORIGIN' },
          { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
          { key: 'Referrer-Policy', value: 'same-origin' },
          { key: 'Permissions-Policy', value: PERMISSIONS_POLICY },
          ...HSTS,
        ],
      },
      {
        source: '/:path*',
        has: DIARY_HOSTS,
        headers: [
          { key: 'X-Robots-Tag', value: DIARY_ROBOTS },
          { key: 'Referrer-Policy', value: DIARY_REFERRER },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
          { key: 'Cross-Origin-Resource-Policy', value: 'same-origin' },
          { key: 'Permissions-Policy', value: DIARY_PERMISSIONS_POLICY },
          ...HSTS,
        ],
      },
    ];
  },
};
