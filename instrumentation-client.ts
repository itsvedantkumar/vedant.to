// PostHog browser client; Next runs this once before hydration, production deploys only.
// Collects: pageviews, page leaves (with scroll depth), clicks and submits, rage clicks
// (on by default), dead clicks, heatmaps, exceptions, web vitals, session
// replay with inputs masked. Excluded: /keystatic, /dashboard, /auth, /api, /whisper
// (lib/analytics.ts), surveys, network timing, Do Not Track visitors. Never
// starts on the diary or admin host (shouldInitAnalytics).
// Sent via /ingest (next.config.mjs rewrites): CSP stays same-origin, no third-party host.
import posthog from 'posthog-js';
import {
  isTrackedPath,
  pathnameOf,
  shouldInitAnalytics,
  syncSessionRecording,
} from '@/lib/analytics';

const key = process.env.NEXT_PUBLIC_POSTHOG_KEY;
// Vercel builds previews with NODE_ENV=production too; NEXT_PUBLIC_VERCEL_ENV
// is the discriminator there. Off Vercel, NODE_ENV is all there is, so a
// local `next build && next start` still exercises the client.
const deployEnv = process.env.NEXT_PUBLIC_VERCEL_ENV ?? process.env.NODE_ENV;
const enabled = shouldInitAnalytics({
  key,
  deployEnv,
  hostname: window.location.hostname,
});

if (key && enabled) {
  posthog.init(key, {
    api_host: '/ingest',
    ui_host: 'https://us.posthog.com',
    defaults: '2026-05-30',
    person_profiles: 'identified_only',
    respect_dnt: true,
    capture_pageleave: true,
    capture_exceptions: true,
    capture_performance: { web_vitals: true, network_timing: false },
    disable_surveys: true,
    autocapture: { dom_event_allowlist: ['click', 'submit'] },
    // `capture_heatmaps` replaces the deprecated `enable_heatmaps`. `rageclick`
    // stays at its default (on, with the `defaults` ignore list for pagers).
    capture_heatmaps: true,
    capture_dead_clicks: true,
    session_recording: {
      maskAllInputs: true,
      recordCrossOriginIframes: false,
    },
    before_send: (event) => {
      if (!event) return null;
      const pathname =
        pathnameOf(event.properties?.$current_url) ?? window.location.pathname;
      return isTrackedPath(pathname) ? event : null;
    },
    loaded: (client) => syncSessionRecording(client, window.location.pathname),
  });
  // Same global the PostHog snippet sets. Lets `posthog.debug()` run from the
  // console on production without a redeploy.
  window.posthog = posthog;
}

declare global {
  interface Window {
    posthog?: typeof posthog;
  }
}

/** Next calls this on every App Router transition (Next 15.3+). */
export function onRouterTransitionStart(url: string): void {
  if (!enabled) return;
  syncSessionRecording(posthog, new URL(url, window.location.origin).pathname);
}
