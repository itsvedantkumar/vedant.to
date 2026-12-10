#!/usr/bin/env node
// Browser test of the built site: `npm run e2e`, after `npm run build`.
//
// Vercel runs it at the end of every build command (vercel.json), so each pull
// request's preview build, the required `Vercel` check, fails when a page
// breaks. Production builds skip it on purpose: a CMS save commits straight to
// main, and a browser hiccup must never hold that save back from going live.
//
// Locally it drives Google Chrome (`channel: 'chrome'`); in the Vercel build it
// uses the Chromium that @sparticuz/chromium ships.

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

if (process.env.VERCEL_ENV === 'production') {
  console.log(
    'e2e: skipped on production builds (every pull request runs it on its preview build)'
  );
  process.exit(0);
}

if (!existsSync(join(root, '.next', 'BUILD_ID'))) {
  console.error('e2e: run npm run build first');
  process.exit(1);
}

const { status } = spawnSync(
  process.execPath,
  [
    '--experimental-strip-types',
    '--import',
    './tests/setup.mjs',
    '--test',
    '--test-timeout=180000',
    'tests/e2e/site.test.ts',
  ],
  { cwd: root, stdio: 'inherit' }
);
process.exit(status ?? 1);
