// instrumentation-client.ts with a fake posthog-js and the least window it
// needs: what leaves the browser after a reader was on a page analytics never
// sees. The rules themselves: tests/analytics.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as settle } from 'node:timers/promises';
import { stub } from '@/tests/alias-hook.mjs';
import { SITE_HOST } from '@/lib/constants';
import posthog from '@/tests/fakes/posthog-js';

stub('posthog-js', '@/tests/fakes/posthog-js');

const SITE = `https://${SITE_HOST}`;

test('after an excluded page, the next event and the recorder say nothing of it', async (t) => {
  const location = new URL(`${SITE}/whisper`);
  const document = {
    cookie: 'vid=01a28d09-0000-7000-8000-00000000d001',
    visibilityState: 'hidden',
    addEventListener() {},
  };
  Object.assign(globalThis, {
    document,
    window: { location, document, addEventListener() {}, getSelection: () => null },
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  process.env.NEXT_PUBLIC_POSTHOG_KEY = 'phc_page_script_test';
  process.env.NEXT_PUBLIC_VERCEL_ENV = 'production';
  const { onRouterTransitionStart } = await import('@/instrumentation-client');
  for (let i = 0; i < 20 && !posthog.options; i++) {
    t.mock.timers.tick(1_000);
    await settle();
  }
  const { options } = posthog;
  assert.ok(options, 'PostHog started');

  assert.equal(
    options.before_send({
      event: '$pageview',
      properties: { $current_url: `${SITE}/whisper` },
    }),
    null
  );

  onRouterTransitionStart('/blog');
  assert.deepEqual(posthog.recorder, [], 'the excluded page is still on the screen');
  location.pathname = '/blog';
  const event = options.before_send({
    event: '$pageview',
    properties: {
      $current_url: `${SITE}/blog`,
      $prev_pageview_pathname: '/whisper',
      $prev_pageview_duration: 41,
      $session_entry_url: `${SITE}/whisper`,
    },
    $set_once: { $initial_current_url: `${SITE}/whisper` },
  });
  assert.doesNotMatch(JSON.stringify(event), /whisper|prev_pageview/);
  assert.match(JSON.stringify(event), /blog/);
  t.mock.timers.tick(1_000);
  assert.deepEqual(posthog.recorder, ['start']);
});
