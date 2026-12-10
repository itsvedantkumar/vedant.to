// Spike: can the Vercel build image launch Chromium at all?
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chromium as playwright, type Browser } from 'playwright-core';

let browser: Browser;

before(async () => {
  if (process.env.VERCEL) {
    // Imported only here: loading it rewrites LD_LIBRARY_PATH and HOME for
    // the Amazon Linux build image, which a local run must not get.
    const { default: chromium } = await import('@sparticuz/chromium');
    browser = await playwright.launch({
      args: chromium.args,
      executablePath: await chromium.executablePath(),
    });
  } else {
    browser = await playwright.launch({ channel: 'chrome' });
  }
});

after(async () => {
  await browser?.close();
});

test('the browser launches and loads about:blank', async () => {
  const page = await browser.newPage();
  await page.goto('about:blank');
  assert.equal(await page.evaluate(() => document.readyState), 'complete');
  console.log(`e2e spike: ${browser.version()}`);
});
