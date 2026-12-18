// Browser test of the dashboard's sign-out: `npm run e2e:dashboard`, after
// `npm run build`. Needs redis-server (brew install redis); WebKit runs when
// installed (npx playwright-core install webkit).
//
// The production build under `next start`, a throwaway redis-server behind the
// Upstash-shaped bridge (sign-out bumps the session epoch there) and a session
// cookie signed with the server's own secret. PostHog is unset, so analytics
// shows its "not connected" page. Outside Vercel production there is no admin
// host, so the dashboard is served by path on localhost.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { webkit, type Browser, type BrowserContext, type Page } from 'playwright-core';
import { SESSION_COOKIE, signSession } from '@/lib/auth/session';
import { SITE_URL } from '@/lib/constants';
import { freePort, launchBrowser, startServer, type Server } from '@/tests/e2e/server';
import {
  redisMissing,
  startLocalUpstash,
  type LocalUpstash,
} from '@/tests/helpers/upstash-bridge';

const SECRET = randomBytes(32).toString('hex');

let local: LocalUpstash | undefined;
let server: Server | undefined;
const browsers: { name: string; browser: Browser }[] = [];

before(async () => {
  if (redisMissing) return;
  local = await startLocalUpstash();
  server = await startServer(await freePort(), {
    KEYSTATIC_SESSION_SECRET: SECRET,
    UPSTASH_REDIS_REST_URL: local.url,
    UPSTASH_REDIS_REST_TOKEN: 'local-test',
    VERCEL_ENV: undefined,
    VERCEL_URL: undefined,
    POSTHOG_PERSONAL_API_KEY: undefined,
    POSTHOG_PROJECT_ID: undefined,
  });
  browsers.push({ name: 'Chrome', browser: await launchBrowser() });
  if (existsSync(webkit.executablePath())) {
    browsers.push({ name: 'WebKit', browser: await webkit.launch() });
  }
});

after(async () => {
  try {
    for (const { browser } of browsers) await browser.close();
  } finally {
    server?.stop();
    await local?.stop();
  }
});

/** A signed-in phone-width context: the session cookie the passkey login sets. */
async function signedIn(browser: Browser): Promise<BrowserContext> {
  const base = server!.base;
  const context = await browser.newContext({
    baseURL: base,
    viewport: { width: 390, height: 844 },
  });
  // Sign-out ends every session by bumping the epoch (lib/webauthn/store.ts),
  // so each context signs in anew at the current one.
  const ep = Number((await local!.raw.send(['GET', 'ks:session:epoch'])) ?? 0);
  const cookie = await signSession({ m: 'passkey', cid: 'e2e-dashboard', ep }, SECRET);
  await context.addCookies([{ name: SESSION_COOKIE, value: cookie, url: base }]);
  // `next start` runs as production, where checkOrigin takes only the site's
  // own origin, not localhost: the API calls carry that origin, as they would
  // when the page is served from it. Sent from here, because a browser keeps
  // its own Origin header on a request it continues.
  await context.route('**/api/**', async (route) => {
    const headers = { ...route.request().headers(), origin: SITE_URL };
    await route.fulfill({ response: await route.fetch({ headers }) });
  });
  return context;
}

/** Everything a reader could see. */
const shown = (page: Page) => page.evaluate(() => document.body.innerText);

/** Waits for the address; on a timeout, says where the page is and what it shows. */
async function reach(page: Page, url: RegExp): Promise<void> {
  try {
    await page.waitForURL(url, { waitUntil: 'commit', timeout: 15_000 });
  } catch {
    assert.fail(`still at ${page.url()} showing:\n${(await shown(page)).slice(0, 400)}`);
  }
}

const NOT_CONNECTED = 'analytics isn’t connected yet';

test('the editor renders for the signed-in owner', async (t) => {
  if (redisMissing) return t.skip('redis-server is not installed (brew install redis)');
  for (const { name, browser } of browsers) {
    const context = await signedIn(browser);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(String(err)));
    // Keystatic's GitHub mode, running in the page, moves a localhost visit to
    // 127.0.0.1 (where its OAuth callback lives): that client-side move proves
    // the page rendered and the editor's app started.
    const moved = page.waitForRequest(
      (r) => r.isNavigationRequest() && new URL(r.url()).hostname === '127.0.0.1'
    );
    const res = await page.goto('/keystatic');
    assert.equal(res?.status(), 200, name);
    assert.equal(new URL((await moved).url()).pathname, '/keystatic', name);
    assert.deepEqual(errors, [], name);
    await context.close();
  }
});

test('after sign-out, Back shows the sign-in page, never a dashboard page', async (t) => {
  if (redisMissing) return t.skip('redis-server is not installed (brew install redis)');
  for (const { name, browser } of browsers) {
    const context = await signedIn(browser);
    const page = await context.newPage();
    await page.goto('/dashboard');
    // Client navigations, so the router cache holds the analytics page.
    await page.getByRole('link', { name: /^analytics/ }).click();
    await reach(page, /\/dashboard\/analytics$/);
    await page.getByText(NOT_CONNECTED).waitFor();
    await page.getByRole('link', { name: '← admin' }).click();
    await reach(page, /\/dashboard$/);
    await page.getByRole('button', { name: 'sign out' }).click();
    await reach(page, /\/auth\/keystatic$/);

    // Back may restore a page from memory with no request at all, so there is
    // nothing to wait on but time: give either outcome a moment to show.
    await page.goBack({ waitUntil: 'commit' });
    await page.waitForTimeout(1500);
    assert.ok(
      !(await shown(page)).includes(NOT_CONNECTED),
      `${name}: Back showed analytics`
    );
    await context.close();
  }
});

test('the visitors pages fit a phone and their back links step up, keeping the range', async (t) => {
  if (redisMissing) return t.skip('redis-server is not installed (brew install redis)');
  for (const { name, browser } of browsers) {
    const context = await signedIn(browser);
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(String(err)));

    await page.goto('/dashboard/analytics/visitors/a-visitor?range=30d&me=1');
    await page.getByText(NOT_CONNECTED).waitFor();
    await page.getByRole('link', { name: '← visitors' }).click();
    await reach(page, /\/dashboard\/analytics\/visitors\?range=30d&me=1$/);
    await page.getByText(NOT_CONNECTED).waitFor();
    const wide = await page.evaluate(() => document.documentElement.scrollWidth);
    assert.ok(wide <= 390, `${name}: the list scrolls sideways (${wide} px)`);

    await page.getByRole('link', { name: '← analytics' }).click();
    await reach(page, /\/dashboard\/analytics\?range=30d&me=1$/);
    await page.getByRole('link', { name: '← admin' }).waitFor();
    assert.deepEqual(errors, [], name);
    await context.close();
  }
});
