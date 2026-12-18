// PostHog browser client; Next runs this once before hydration, production deploys only.
// Collects: pageviews, page leaves (with scroll depth), clicks and submits, copied
// text, rage clicks (on by default), dead clicks, heatmaps, exceptions, web vitals,
// session replay with inputs masked, a person profile for every visitor with the
// device facts the browser gives without a prompt (lib/visitor-facts.ts), and the
// owner mark on browsers that signed into admin (isOwnerBrowser).
// Excluded: /keystatic, /dashboard, /auth, /api, /whisper
// (lib/analytics.ts), surveys, network timing, Do Not Track visitors. Never
// starts on the diary or admin host (shouldInitAnalytics).
// Sent via /ingest (next.config.mjs rewrites): CSP stays same-origin, no third-party host.
import posthog from 'posthog-js';
import {
  isOwnerBrowser,
  isTrackedPath,
  pathnameOf,
  shouldInitAnalytics,
  syncSessionRecording,
} from '@/lib/analytics';
import { basicFacts, changedSince, gpuFact, hintFacts } from '@/lib/visitor-facts';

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
    person_profiles: 'always',
    respect_dnt: true,
    capture_pageleave: true,
    capture_exceptions: true,
    capture_performance: { web_vitals: true, network_timing: false },
    disable_surveys: true,
    autocapture: { dom_event_allowlist: ['click', 'submit'], capture_copied_text: true },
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
    loaded: (client) => {
      syncSessionRecording(client, window.location.pathname);
      void describeVisitor(client);
    },
  });
  // Same global the PostHog snippet sets. Lets `posthog.debug()` run from the
  // console on production without a redeploy.
  window.posthog = posthog;
}

/**
 * Marks the owner's browser as internal and stores the device facts on the
 * visitor's person. Each is sent only when it changed since this browser last
 * sent it (changedSince). Never throws: analytics must not break a page.
 */
async function describeVisitor(
  client: Pick<typeof posthog, 'setInternalOrTestUser' | 'setPersonProperties'>
): Promise<void> {
  // before_send would drop the person update on an untracked path anyway.
  if (!isTrackedPath(window.location.pathname)) return;
  let storage: Storage | null = null;
  try {
    // Reading the property throws where storage is blocked; then nothing is memoised.
    storage = window.localStorage;
  } catch {}
  try {
    if (isOwnerBrowser(document.cookie) && changedSince(storage, 'ph-own', '1')) {
      client.setInternalOrTestUser();
    }
    const facts = {
      ...basicFacts(window),
      ...gpuFact(document),
      ...(await hintFacts(navigator)),
    };
    if (
      Object.keys(facts).length &&
      changedSince(storage, 'ph-facts', JSON.stringify(facts))
    ) {
      client.setPersonProperties(facts);
    }
  } catch {
    // Swallowed on purpose: the facts are sent on a later visit.
  }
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
