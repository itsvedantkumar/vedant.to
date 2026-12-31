// Covers lib/analytics.ts, the path filter instrumentation-client.ts applies
// before any event leaves the browser: admin routes never reach PostHog.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  clearOwnerCookie,
  isTrackedPath,
  OWNER_COOKIE,
  ownerCookie,
  pathnameOf,
  selectsUncaptured,
  shouldInitAnalytics,
  syncSessionRecording,
  UNTRACKED_PREFIXES,
  recorderSwitch,
  withoutUntracked,
} from '@/lib/analytics';
import { ADMIN_HOST, DIARY_HOST, SITE_HOST } from '@/lib/constants';

test('public pages are tracked', () => {
  for (const p of ['/', '/blog', '/blog/some-post', '/daily/17-august-2026', '/quotes']) {
    assert.equal(isTrackedPath(p), true, p);
  }
});

test('admin prefixes and everything under them are not tracked', () => {
  for (const prefix of UNTRACKED_PREFIXES) {
    assert.equal(isTrackedPath(prefix), false, prefix);
    assert.equal(isTrackedPath(`${prefix}/`), false);
    assert.equal(isTrackedPath(`${prefix}/deeper/path`), false);
  }
});

test('a public page whose name merely starts with an admin prefix is tracked', () => {
  assert.equal(isTrackedPath('/authors'), true);
  assert.equal(isTrackedPath('/apis-i-like'), true);
});

test('pathnameOf extracts the path from an absolute URL and rejects junk', () => {
  assert.equal(
    pathnameOf('https://example.com/keystatic/branch/main?x=1'),
    '/keystatic/branch/main'
  );
  assert.equal(pathnameOf('not a url'), null);
  assert.equal(pathnameOf(undefined), null);
  assert.equal(pathnameOf(42), null);
});

test('the dashboard is never tracked', () => {
  for (const p of ['/dashboard', '/dashboard/analytics', '/dashboard/any/x']) {
    assert.equal(isTrackedPath(p), false, p);
  }
});

test('PostHog never starts on the admin host', () => {
  const on = { key: 'phc_x', deployEnv: 'production', hostname: ADMIN_HOST };
  assert.equal(shouldInitAnalytics(on), false);
});

test('the whisper form is never tracked', () => {
  assert.equal(isTrackedPath('/whisper'), false);
  assert.equal(isTrackedPath('/whisper/thanks'), false);
});

test('syncSessionRecording starts on public pages and stops on admin pages', () => {
  const calls: string[] = [];
  const client = {
    startSessionRecording: () => calls.push('start'),
    stopSessionRecording: () => calls.push('stop'),
  };
  syncSessionRecording(client, '/');
  syncSessionRecording(client, '/keystatic/collection/posts');
  syncSessionRecording(client, '/blog/some-post');
  syncSessionRecording(client, '/whisper');
  assert.deepEqual(calls, ['start', 'stop', 'start', 'stop']);
});

test('recorderSwitch: leaving an excluded page, recording starts only after the next page is shown', () => {
  const calls: string[] = [];
  const client = {
    startSessionRecording: () => calls.push('start'),
    stopSessionRecording: () => calls.push('stop'),
  };
  let shown = '/whisper';
  const waiting: (() => void)[] = [];
  const pass = () => waiting.splice(0).forEach((run) => run());
  const go = recorderSwitch(
    client,
    () => shown,
    (run) => waiting.push(run)
  );
  // A link: the address changes only when the next page is on the screen.
  go('/blog');
  assert.deepEqual(calls, []);
  pass();
  assert.deepEqual(calls, [], 'still on the excluded page');
  shown = '/blog';
  pass();
  assert.deepEqual(calls, ['start']);
  go('/quotes');
  shown = '/quotes';
  assert.deepEqual(calls, ['start', 'start'], 'between public pages, at once');

  // The Back button: the address changes first.
  go('/whisper');
  shown = '/whisper';
  assert.equal(calls.at(-1), 'stop');
  shown = '/quotes';
  go('/quotes');
  assert.equal(calls.at(-1), 'stop');
  pass();
  assert.equal(calls.at(-1), 'start');

  // Back on an excluded page before the wait is over: never started.
  shown = '/whisper';
  go('/whisper');
  go('/blog');
  go('/whisper');
  pass();
  assert.equal(calls.at(-1), 'stop');
  assert.deepEqual(waiting, []);
});

test('withoutUntracked: an event names no excluded page, wherever it says it', () => {
  const site = `https://${SITE_HOST}`;
  const event = withoutUntracked(
    {
      properties: {
        $current_url: `${site}/blog`,
        $pathname: '/blog',
        title: 'The title of the page before',
        $pageview_id: 'b',
        $prev_pageview_id: 'a',
        $prev_pageview_pathname: '/whisper',
        $prev_pageview_duration: 41,
        $prev_pageview_max_scroll: 3,
        $referrer: `${site}/whisper?x=1`,
        $referring_domain: SITE_HOST,
        $session_entry_url: `${site}/whisper`,
        $session_entry_pathname: '/whisper',
        $session_entry_referrer: 'https://news.example.org/a',
        $session_entry_referring_domain: 'news.example.org',
        $heatmap_data: { [`${site}/whisper`]: [{ x: 1 }], [`${site}/blog`]: [{ x: 2 }] },
        $set: { $current_url: `${site}/whisper` },
      },
      $set: { device_cores: 8 },
      $set_once: {
        $initial_current_url: `${site}/whisper`,
        $initial_pathname: '/whisper',
        $initial_referrer: '$direct',
        arrival_ref: `${site}/whisper`,
      },
    },
    SITE_HOST
  );
  assert.deepEqual(event, {
    properties: {
      $current_url: `${site}/blog`,
      $pathname: '/blog',
      $pageview_id: 'b',
      $referrer: '$direct',
      $referring_domain: '$direct',
      $session_entry_referrer: 'https://news.example.org/a',
      $session_entry_referring_domain: 'news.example.org',
      $heatmap_data: { [`${site}/blog`]: [{ x: 2 }] },
      $set: {},
    },
    $set: { device_cores: 8 },
    $set_once: { $initial_referrer: '$direct', arrival_ref: '$direct' },
  });
});

test('withoutUntracked: an event of public pages is left as it is', () => {
  const event = () => ({
    properties: {
      $current_url: `https://${SITE_HOST}/blog`,
      title: 'Blog',
      $prev_pageview_pathname: '/',
      $prev_pageview_duration: 3,
      $referrer: 'https://news.example.org/api/x',
      $referring_domain: 'news.example.org',
      $elements: [{ attr__href: '/blog/x' }],
      nothing: null,
    },
    $set_once: { $initial_pathname: '/' },
  });
  assert.deepEqual(withoutUntracked(event(), SITE_HOST), event());
});

test('the owner cookie carries the signed mark to the site and its subdomains, out of scripts’ reach', () => {
  assert.equal(OWNER_COOKIE, 'own');
  assert.equal(
    ownerCookie('body.sig'),
    `own=body.sig; Domain=${SITE_HOST}; Path=/; Max-Age=34560000; SameSite=Lax; Secure; HttpOnly`
  );
});

test('clearing the owner cookie ends it with the same scope it was set with', () => {
  assert.equal(
    clearOwnerCookie(),
    `own=; Domain=${SITE_HOST}; Path=/; Max-Age=0; SameSite=Lax; Secure; HttpOnly`
  );
});

test('PostHog starts on production builds of the site and never on the diary', () => {
  const on = { key: 'phc_x', deployEnv: 'production', hostname: SITE_HOST };
  assert.equal(shouldInitAnalytics(on), true);
  assert.equal(shouldInitAnalytics({ ...on, hostname: DIARY_HOST }), false);
  assert.equal(shouldInitAnalytics({ ...on, hostname: 'diary.localhost' }), false);
  assert.equal(shouldInitAnalytics({ ...on, key: undefined }), false);
  assert.equal(shouldInitAnalytics({ ...on, key: '' }), false);
  assert.equal(shouldInitAnalytics({ ...on, deployEnv: 'preview' }), false);
  assert.equal(shouldInitAnalytics({ ...on, deployEnv: undefined }), false);
});

// PostHog checks `ph-no-capture` only where a copied selection starts, so a
// copy from the paragraph above an opened redacted line would send its words.
test('selectsUncaptured: any selected range touching an opted-out element counts', () => {
  const [open, other] = [{}, {}] as Node[];
  const page = (secrets: Node[]) =>
    ({ querySelectorAll: () => secrets }) as unknown as Document;
  const selecting = (...touched: Node[][]) =>
    ({
      rangeCount: touched.length,
      getRangeAt: (i: number) => ({
        intersectsNode: (node: Node) => touched[i].includes(node),
      }),
    }) as unknown as Selection;
  assert.equal(selectsUncaptured(selecting([open]), page([other, open])), true);
  assert.equal(selectsUncaptured(selecting([], [open]), page([open])), true);
  assert.equal(selectsUncaptured(selecting([other]), page([open])), false);
  assert.equal(selectsUncaptured(selecting([open]), page([])), false);
  assert.equal(selectsUncaptured(null, page([open])), false);
});
