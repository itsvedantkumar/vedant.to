// PostHog browser client; Next runs this once before hydration, production deploys only.
// Collects: pageviews, page leaves (with scroll depth), clicks and submits, copied
// text, rage clicks (on by default), dead clicks, heatmaps, exceptions, web vitals,
// session replay with inputs masked, a person profile for every visitor with the
// device facts the browser gives without a prompt (hardware, display, network,
// keyboard layout, storage quota and a private-window guess, media device counts,
// ad blocker, in-app browser, clock format), its fingerprint, the public
// addresses WebRTC's STUN servers see (also a `visitor_network` event on every
// load), and first-touch referrer and utm tags (lib/visitor-facts.ts). It also
// reports to the server (/api/seen, lib/visitor-report.ts) once a page load
// with those addresses, and when the reader first stays 30 visible seconds,
// opens a second page or has their id restored from a stored copy, then first
// clicks; the server labels the visitor from these. Do Not Track visitors are
// collected too. Under the consent switch
// (lib/consent.ts), a reader asked first gets nothing (no PostHog, facts,
// fingerprint, reports or id copies) until they agree in the banner, a reader
// who said no never does, and a load the proxy did not handle (no answer, and
// no word from it that none is needed) is not counted.
// The person is the server's visitor id (the `vid` cookie proxy.ts sets,
// lib/visitor-id.ts), so the script's events and the server's page views share it.
// Copies of the id live in localStorage, IndexedDB and Cache Storage
// (lib/visitor-backup.ts): when the cookie is lost and a copy is not, the copy
// wins, the cookie is set back to it, and a `vid_restored` event names the id
// it replaced, which links the page view the server just recorded under that id.
// PostHog starts after the copies are read, at most 300 ms late.
// Excluded: /keystatic, /dashboard, /auth, /api, /whisper, also as the page
// before or a referrer (lib/analytics.ts), surveys, network timing. Never starts on the diary or
// admin host (shouldInitAnalytics).
// Sent via /mx (next.config.mjs rewrites, app/mx/array/[token]/config): CSP
// stays same-origin, no third-party host.
import posthog from 'posthog-js';
import {
  isTrackedPath,
  pathnameOf,
  recorderSwitch,
  selectsUncaptured,
  shouldInitAnalytics,
  syncSessionRecording,
  withoutUntracked,
} from '@/lib/analytics';
import { pageConsentState, whenConsented } from '@/lib/consent';
import { browserStores, resolveVisitorId } from '@/lib/visitor-backup';
import {
  adblockFact,
  arrivalFacts,
  basicFacts,
  changedSince,
  fingerprintFacts,
  gpuFact,
  hintFacts,
  keyboardFact,
  mediaFacts,
  moreFacts,
  storageFacts,
  webrtcFacts,
} from '@/lib/visitor-facts';
import { visitorBootstrap, visitorCookie } from '@/lib/visitor-id';
import {
  afterVisible,
  createReporter,
  type Reporter,
  watchEvents,
} from '@/lib/visitor-report';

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
  whenConsented(
    () =>
      pageConsentState({
        mode: process.env.NEXT_PUBLIC_ANALYTICS_CONSENT,
        cookieHeader: document.cookie,
      }),
    window,
    () => void start(key)
  );
}

/** localStorage, or null where reading the property throws (storage blocked). */
function localStore(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Settles the reader's id from the cookie and its stored copies, then starts PostHog. */
async function start(key: string): Promise<void> {
  const storage = localStore();
  const reporter = createReporter({
    // Lost reports are re-sent by a later page; nothing here may break the page.
    send: (body) =>
      fetch('/api/seen', {
        method: 'POST',
        keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body,
      }).catch(() => {}),
    storage,
  });
  const seen = watchEvents(reporter);
  const visitor = await resolveVisitorId({
    cookieId: visitorBootstrap(document.cookie)?.distinctID ?? null,
    stores: browserStores(window),
    setCookie: (id) => {
      // Safari caps a script-set cookie at 7 days; the server renews it on the next load.
      document.cookie = visitorCookie(id, window.location.hostname);
    },
  });
  posthog.init(key, {
    api_host: '/mx',
    ui_host: 'https://us.posthog.com',
    defaults: '2026-05-30',
    ...(visitor.id
      ? { bootstrap: { distinctID: visitor.id, isIdentifiedID: false } }
      : {}),
    person_profiles: 'always',
    respect_dnt: false,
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
      if (!isTrackedPath(pathname)) return null;
      if (
        event.event === '$copy_autocapture' &&
        selectsUncaptured(window.getSelection(), document)
      ) {
        return null;
      }
      seen(event.event);
      return withoutUntracked(event, window.location.hostname);
    },
    loaded: (client) => {
      syncSessionRecording(client, window.location.pathname);
      if (visitor.replaced) {
        client.capture('vid_restored', { vid_replaced: visitor.replaced });
      }
      void describeVisitor(client, storage, reporter);
    },
  });
  afterVisible(document, 30_000, () => {
    if (isTrackedPath(window.location.pathname)) reporter.note('s');
  });
  // Same global the PostHog snippet sets. Lets `posthog.debug()` run from the
  // console on production without a redeploy.
  window.posthog = posthog;
}

const nextFrame = () =>
  new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

/**
 * Stores the device facts on the visitor's person, with the first visit's
 * referrer and utm tags set once, then sends the server its hello with the
 * WebRTC addresses. The facts are sent only when they changed since this
 * browser last sent them (changedSince; nothing is memoised without
 * `storage`); the WebRTC addresses also go out on every load as a
 * `visitor_network` event, so each visit's address is kept. The in-app
 * browser rides on every event of the session. Never throws: analytics must
 * not break a page.
 */
async function describeVisitor(
  client: Pick<
    typeof posthog,
    'capture' | 'register_for_session' | 'setPersonProperties'
  >,
  storage: Storage | null,
  reporter: Reporter
): Promise<void> {
  // before_send would drop the person update on an untracked path anyway.
  if (!isTrackedPath(window.location.pathname)) return;
  let ips: string[] = [];
  try {
    const facts = { ...basicFacts(window), ...moreFacts(window), ...gpuFact(document) };
    if (typeof facts.in_app === 'string') {
      client.register_for_session({ in_app: facts.in_app });
    }
    // Each is bounded; the slowest is WebRTC's gathering, at most 2 seconds.
    const found = await Promise.all([
      hintFacts(navigator),
      keyboardFact(navigator),
      storageFacts(navigator),
      mediaFacts(navigator),
      adblockFact(document, nextFrame),
      webrtcFacts(window),
      fingerprintFacts(),
    ]);
    Object.assign(facts, ...found);
    if (typeof facts.webrtc_ips === 'string') {
      client.capture('visitor_network', { webrtc_ips: facts.webrtc_ips });
      ips = facts.webrtc_ips.split(', ');
    }
    if (
      Object.keys(facts).length &&
      changedSince(storage, 'ph-facts', JSON.stringify(facts))
    ) {
      client.setPersonProperties(
        facts,
        arrivalFacts(document.referrer, window.location.search)
      );
    }
  } catch {
    // Swallowed on purpose: the facts are sent on a later visit.
  }
  // Sent even without addresses: the server labels a visit by its hello.
  reporter.hello(ips);
}

declare global {
  interface Window {
    posthog?: typeof posthog;
  }
}

const switchRecorder = recorderSwitch(posthog, () => window.location.pathname);

/** Next calls this on every App Router transition (Next 15.3+). */
export function onRouterTransitionStart(url: string): void {
  // Before PostHog has started (start() waits on the stored ids) there is nothing to sync.
  if (!enabled || !posthog.__loaded) return;
  switchRecorder(new URL(url, window.location.origin).pathname);
}
