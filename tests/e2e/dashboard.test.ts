// Browser test of the dashboard's writings: `npm run e2e:dashboard`, after
// `npm run build`. Needs redis-server (brew install redis); WebKit runs when
// installed (npx playwright-core install webkit).
//
// The production build under `next start`, a throwaway redis-server behind the
// Upstash-shaped bridge, a throwaway writings key and a session cookie signed
// with the server's own secret. Outside Vercel production there is no admin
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
const NOTE_URL = /\/dashboard\/writings\/[0-9a-f-]{36}$/;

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
    WRITINGS_KEY: randomBytes(32).toString('base64'),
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

/** Everything a reader could see: visible text and every field's value. */
const shown = (page: Page) =>
  page.evaluate(() =>
    [
      document.body.innerText,
      ...[...document.querySelectorAll('input, textarea')].map(
        (field) => (field as HTMLInputElement).value
      ),
    ].join('\n')
  );

/** Waits for the address; on a timeout, says where the page is and what it shows. */
async function reach(page: Page, url: RegExp): Promise<void> {
  try {
    await page.waitForURL(url, { waitUntil: 'commit', timeout: 15_000 });
  } catch {
    assert.fail(`still at ${page.url()} showing:\n${(await shown(page)).slice(0, 400)}`);
  }
}

test('the first save keeps what was typed while it was saving', async (t) => {
  if (redisMissing) return t.skip('redis-server is not installed (brew install redis)');
  for (const { name, browser } of browsers) {
    const context = await signedIn(browser);
    const page = await context.newPage();
    await page.goto('/dashboard/writings/new');
    const body = page.getByLabel('body');
    await page.getByLabel('title').fill('kept');
    await body.fill('before save');

    // Hold the first save until more has been typed.
    const { promise: typed, resolve: release } = Promise.withResolvers<void>();
    await page.route('**/api/dashboard/writings', async (route) => {
      await typed;
      await route.fallback();
    });
    await page.keyboard.press('ControlOrMeta+s');
    await body.pressSequentially(' and after');
    release();

    await reach(page, NOTE_URL);
    await page.getByRole('status').filter({ hasText: 'saved' }).waitFor();
    await page.waitForLoadState('networkidle');
    assert.equal(await body.inputValue(), 'before save and after', name);

    // The second save goes to the same note, and a reload shows all of it.
    await page.keyboard.press('ControlOrMeta+s');
    await page.getByRole('status').filter({ hasText: 'saved' }).waitFor();
    await page.reload();
    assert.equal(
      await page.getByLabel('body').inputValue(),
      'before save and after',
      name
    );
    await context.close();
  }
});

test('after sign-out, Back shows the sign-in page, never the note', async (t) => {
  if (redisMissing) return t.skip('redis-server is not installed (brew install redis)');
  for (const { name, browser } of browsers) {
    const context = await signedIn(browser);
    const secret = `private line ${randomBytes(6).toString('hex')}`;
    const made = await context.request.post('/api/dashboard/writings', {
      headers: { origin: SITE_URL },
      data: { title: `note for ${name}`, body: secret },
    });
    assert.equal(made.status(), 201, name);

    const page = await context.newPage();
    await page.goto('/dashboard/writings');
    await page.getByRole('link', { name: `note for ${name}` }).click();
    await reach(page, NOTE_URL);
    assert.ok((await shown(page)).includes(secret), `${name}: the note opened`);
    await page.getByRole('link', { name: '← admin' }).click();
    await page.getByRole('button', { name: 'sign out' }).click();
    await reach(page, /\/auth\/keystatic$/);

    // Back may restore a page from memory with no request at all, so there is
    // nothing to wait on but time: give either outcome a moment to show.
    await page.goBack({ waitUntil: 'commit' });
    await page.waitForTimeout(1500);
    assert.ok(!(await shown(page)).includes(secret), `${name}: Back showed the note`);
    await context.close();
  }
});
