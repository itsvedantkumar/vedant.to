// Browser test of the production build: `npm run e2e` (scripts/e2e.mjs).
//
// Starts `next start` on localhost with throwaway secrets, then drives a
// headless browser through the home page, a blog post, the redacted lines, the
// CMS login gate and the diary host as a stranger sees it. Analytics and every third-party host
// are answered with an empty 204, so a run sends nothing out and depends on
// nothing outside the build except the asset host, whose images test 2 checks.
import { after, afterEach, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, BrowserContext, Page, Route } from 'playwright-core';
import { ASSETS_URL, SITE_DESCRIPTION, SITE_NAME, SOCIAL_LINKS } from '@/lib/constants';
import { getPublishedPosts } from '@/lib/posts';
import { freePort, launchBrowser, startServer, type Server } from '@/tests/e2e/server';

const root = process.cwd();
const assetOrigin = new URL(ASSETS_URL).origin;

let server: Server | undefined;
let browser: Browser | undefined;
let context: BrowserContext;
let diaryOrigin: string;
let anyFailed = false;

before(async () => {
  const port = await freePort();
  server = await startServer(port);
  browser = await launchBrowser();
  context = await browser.newContext({ baseURL: server.base });
  diaryOrigin = `http://diary.localhost:${port}`;
  const localHosts = [`localhost:${port}`, `diary.localhost:${port}`];
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    const local = localHosts.includes(url.host) && !url.pathname.startsWith('/mx/');
    return local || url.origin === assetOrigin
      ? route.continue()
      : route.fulfill({ status: 204 });
  });
});

afterEach((t) => {
  // TestContext.passed exists at runtime (Node 24) but not in @types/node yet.
  if ('passed' in t && t.passed === false) anyFailed = true;
});

after(async () => {
  try {
    await browser?.close();
  } finally {
    server?.stop();
    if (anyFailed && server?.stderr())
      console.error(`next start stderr:\n${server.stderr()}`);
  }
});

// Vercel adds its feedback toolbar, a vercel.live script, to preview builds,
// and the site's CSP blocks it there. Production builds have no toolbar.
const PREVIEW_TOOLBAR_BLOCKED =
  /^Loading the script 'https:\/\/vercel\.live\/[^']*' violates the following Content Security Policy directive/;

/** A fresh page that records uncaught errors and console errors. */
async function openPage(): Promise<{
  page: Page;
  pageErrors: string[];
  consoleErrors: string[];
}> {
  const page = await context.newPage();
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(String(err)));
  page.on('console', (msg) => {
    if (msg.type() === 'error' && !PREVIEW_TOOLBAR_BLOCKED.test(msg.text()))
      consoleErrors.push(msg.text());
  });
  return { page, pageErrors, consoleErrors };
}

test('home page renders', async () => {
  const { page, pageErrors, consoleErrors } = await openPage();
  const res = await page.goto('/');
  assert.equal(res?.status(), 200);
  // Only the diary page plays audio (from blob: URLs); the site's policy stays as it was.
  const csp = res?.headers()['content-security-policy'] ?? '';
  assert.match(csp, /default-src 'self'/);
  assert.doesNotMatch(csp, /media-src/);
  await page.getByRole('heading', { level: 1, name: SITE_NAME, exact: true }).waitFor();
  await page.getByRole('heading', { name: 'Recent Posts' }).waitFor();
  assert.ok((await page.locator('a[href^="/blog/"]').count()) > 0, 'no post links');
  // The menu holds this site's own pages; the profiles hang on the words of the intro.
  const menu = page.getByRole('navigation', { name: 'Main' }).getByRole('link');
  assert.deepEqual(await menu.allInnerTexts(), ['home', 'blog', 'daily', 'quotes']);
  assert.equal(await page.getByText(SITE_DESCRIPTION, { exact: true }).count(), 1);
  for (const [name, url] of [
    ['movies on Letterboxd', SOCIAL_LINKS.letterboxd],
    ['music on Spotify', SOCIAL_LINKS.spotify],
  ]) {
    const link = page.getByRole('main').getByRole('link', { name: name!, exact: true });
    assert.equal(await link.getAttribute('href'), url);
    assert.equal(await link.innerText(), name!.split(' ')[0]);
  }
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
  await page.close();
});

test('a post opens from the blog list and its images load', async () => {
  const { page, pageErrors, consoleErrors } = await openPage();
  // The newest post may carry an image its pull request just added, which
  // preview builds do not upload: answer every image with an empty 204 while
  // it is open, so only the page itself is checked here.
  const noImage = (route: Route) => route.fulfill({ status: 204 });
  await page.route('**/_next/image**', noImage);
  await page.route(`${assetOrigin}/**`, noImage);
  await page.goto('/blog');
  const first = page.locator('main a[href^="/blog/"]').first();
  const href = await first.getAttribute('href');
  assert.ok(href, 'the blog list links no post');
  await first.click();
  await page.waitForURL((url) => url.pathname === href);
  assert.notEqual((await page.locator('h1').first().innerText()).trim(), '');
  assert.notEqual((await page.locator('article').first().innerText()).trim(), '');
  // A client-side navigation fires no load event: wait until the page has
  // requested everything, so its errors land in this half, not the next.
  await page.waitForLoadState('networkidle');
  await page.unrouteAll();

  // The oldest post with a CMS image: a pull request that adds a new image,
  // which preview builds do not upload, cannot fail this check.
  const imagePrefix = `](${ASSETS_URL}/i/`;
  const withImage = (await getPublishedPosts())
    .reverse()
    .find(({ slug }) =>
      readFileSync(join(root, 'content/posts', `${slug}.mdoc`), 'utf8').includes(
        imagePrefix
      )
    );
  if (withImage) {
    await page.goto(`/blog/${withImage.slug}`);
    const images = page.locator('article img');
    const count = await images.count();
    assert.ok(count > 0, `/blog/${withImage.slug} shows no image`);
    for (let i = 0; i < count; i++) {
      const image = images.nth(i);
      await image.scrollIntoViewIfNeeded();
      const loaded = await image.evaluate((el: HTMLImageElement) => {
        if (el.complete) return el.naturalWidth > 0;
        const { promise, resolve } = Promise.withResolvers<boolean>();
        el.addEventListener('load', () => resolve(el.naturalWidth > 0), { once: true });
        el.addEventListener('error', () => resolve(false), { once: true });
        return promise;
      });
      assert.ok(loaded, `image did not load: ${await image.getAttribute('src')}`);
    }
  }

  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);
  await page.close();
});

test('one password opens a redacted line and pays for the others on the page', async () => {
  const { page, pageErrors } = await openPage();
  type Body = { lines: string[]; password: string; page: string };
  const bodies: Body[] = [];
  // The real key is only in production, so the test answers for the route.
  await page.route('**/api/redact', async (route) => {
    const body = route.request().postDataJSON() as Body;
    bodies.push(body);
    if (body.password !== 'right') {
      return route.fulfill({ status: 401, json: { error: 'wrong' } });
    }
    const texts = Object.fromEntries(
      body.lines.map((line, i) => [line, i === 0 ? 'clicked words' : `sibling ${i}`])
    );
    return route.fulfill({ json: { texts } });
  });
  await page.goto('/sidequests');
  const strips = page.locator('main .redacted-strip');
  assert.equal(await strips.count(), 5);

  await strips.nth(1).click();
  const input = page.getByLabel('Password', { exact: true });
  await input.fill('guess');
  await input.press('Enter');
  await page.getByText('nope.').waitFor();
  await input.fill('right');
  await input.press('Enter');
  await page.getByText('clicked words').waitFor();
  assert.equal(await page.getByText(/^sibling/).count(), 0, 'a sibling opened by itself');

  await page.getByRole('button', { name: 'Unlocked already' }).first().click();
  await page.getByText(/^sibling/).waitFor();
  assert.equal(await input.count(), 0, 'the sibling asked for the password again');

  assert.equal(bodies.length, 2);
  for (const body of bodies) {
    assert.equal(body.page, '/sidequests');
    assert.equal(new Set(body.lines).size, 5);
  }
  assert.deepEqual(pageErrors, []);
  await page.close();
});

test('the CMS is behind the login page', async () => {
  const { page, pageErrors } = await openPage();
  await page.goto('/keystatic');
  const url = new URL(page.url());
  assert.equal(url.pathname, '/auth/keystatic');
  assert.equal(url.searchParams.get('next'), '/keystatic');
  await page.getByRole('heading', { name: 'unlock keystatic' }).waitFor();
  await page.getByRole('link', { name: 'manage devices' }).waitFor();
  assert.deepEqual(pageErrors, []);
  await page.close();
});

test('the diary passkey setup page sends a stranger to the login page first', async () => {
  const { page, pageErrors } = await openPage();
  await page.goto('/auth/keystatic/diary');
  const url = new URL(page.url());
  assert.equal(url.pathname, '/auth/keystatic');
  assert.equal(url.searchParams.get('next'), '/auth/keystatic/diary');
  await page.getByRole('heading', { name: 'unlock keystatic' }).waitFor();
  assert.equal(
    await page.getByRole('button', { name: 'set up the diary passkey' }).count(),
    0
  );
  assert.deepEqual(pageErrors, []);
  await page.close();
});

test('the diary host shows a stranger one unlock button, off the record', async () => {
  const { page, pageErrors, consoleErrors } = await openPage();
  const requests: string[] = [];
  page.on('request', (r) => requests.push(r.url()));
  const res = await page.goto(`${diaryOrigin}/`);
  assert.equal(res?.status(), 200);
  const headers = res?.headers() ?? {};
  assert.equal(headers['x-robots-tag'], 'noindex, nofollow, noarchive');
  assert.equal(headers['cache-control'], 'no-store');
  assert.equal(headers['referrer-policy'], 'no-referrer');
  assert.match(headers['content-security-policy'] ?? '', /'nonce-[^']+'/);
  assert.match(headers['content-security-policy'] ?? '', /connect-src 'self';/);

  const unlock = page.getByRole('button', { name: 'unlock the diary with your passkey' });
  await unlock.waitFor();
  // It hydrated under the nonce CSP: React moved focus to the button.
  await page.waitForFunction(() => document.activeElement?.tagName === 'BUTTON');
  assert.equal(await page.locator('main button').count(), 1);
  assert.equal((await page.locator('main').innerText()).trim(), 'unlock →');
  assert.equal(await page.locator('meta[property^="og:"]').count(), 0);
  assert.equal(
    await page.locator('meta[name="robots"]').getAttribute('content'),
    'noindex, nofollow, nocache'
  );

  await page.waitForLoadState('networkidle');
  assert.deepEqual(
    requests.filter((u) => /\/mx\/|posthog/.test(u)),
    [],
    'analytics requested on the diary host'
  );
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(consoleErrors, []);

  // page.request skips the context's routes, which answer /mx/ with a
  // 204 before the server could; the server's own answer is what counts.
  for (const path of ['/blog', '/keystatic', '/mx/e', '/diary', '/api/keystatic/x']) {
    const other = await page.request.get(`${diaryOrigin}${path}`, { maxRedirects: 0 });
    assert.equal(other.status(), 404, path);
  }
  const robots = await page.request.get(`${diaryOrigin}/robots.txt`);
  assert.equal(await robots.text(), 'User-agent: *\nDisallow: /\n');
  await page.close();
});

test('the diary does not exist on the site host', async () => {
  const { page } = await openPage();
  assert.equal((await page.goto('/diary'))?.status(), 404);
  assert.equal((await page.goto('/api/diary/entries'))?.status(), 404);
  await page.close();
});
