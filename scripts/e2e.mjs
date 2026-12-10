#!/usr/bin/env node
// Browser test of the built site: `npm run e2e`, after `npm run build`.
//
// Vercel runs it at the end of every build command (vercel.json), so each pull
// request's preview build, the `Vercel` status check every pull request runs,
// fails when a page breaks. Production builds skip it on purpose: a CMS save
// commits straight to main, and a browser hiccup must never hold that save
// back from going live.
//
// Locally it drives Google Chrome (`channel: 'chrome'`); in the Vercel build it
// uses the Chromium that @sparticuz/chromium ships.

import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   root?: string,
 *   spawn?: (cmd: string, args: string[], options: object) => { status: number | null },
 * }} [options]
 * @returns {number} exit code
 */
export function main({ env = process.env, root = ROOT, spawn = spawnSync } = {}) {
  if (env.VERCEL_ENV === 'production') {
    console.log(
      'e2e: skipped on production builds (every pull request runs it on its preview build)'
    );
    return 0;
  }

  if (!existsSync(join(root, '.next', 'BUILD_ID'))) {
    console.error('e2e: run npm run build first');
    return 1;
  }

  const { status } = spawn(
    process.execPath,
    [
      '--experimental-strip-types',
      '--import',
      './tests/setup.mjs',
      '--test',
      '--test-timeout=180000',
      'tests/e2e/site.test.ts',
    ],
    { cwd: root, env, stdio: 'inherit' }
  );
  return status ?? 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
