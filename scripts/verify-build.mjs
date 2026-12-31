#!/usr/bin/env node
// The first step of every Vercel build (vercel.json): `npm run verify`, unless
// these exact files already passed it.
//
// Merging a pull request makes Vercel build the same files a second time, for
// production. When the merge's files are identical to those of the pull
// request's head, and Vercel reported that head's build green, the checks have
// nothing new to say. Every doubt (a main that had moved on, a CMS save, no
// answer from GitHub) runs them.

import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { site } from '../site.config.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * The pull request head whose files HEAD holds unchanged, or null.
 * @param {string} root
 */
function mergedHead(root) {
  const { status, stdout } = spawnSync(
    'git',
    ['rev-parse', 'HEAD^{tree}', 'HEAD^2^{tree}', 'HEAD^2'],
    { cwd: root, encoding: 'utf8' }
  );
  if (status !== 0) return null;
  const [tree, headTree, head] = stdout.trim().split('\n');
  return tree === headTree ? head : null;
}

/**
 * Whether Vercel's newest word on the commit is a green build that ran: a build
 * its settings told it to skip is a success as well, with another description.
 * @param {string} sha
 * @param {(url: string, init: RequestInit) => Promise<Response>} fetch
 */
async function passed(sha, fetch) {
  try {
    const { owner, repo } = site.github;
    const res = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/commits/${sha}/statuses`,
      { signal: AbortSignal.timeout(10_000) }
    );
    if (!res.ok) return false;
    // Newest first.
    const newest = (await res.json()).find(
      (s) => s.context === 'Vercel' && s.creator?.login === 'vercel[bot]'
    );
    return (
      newest?.state === 'success' && newest.description === 'Deployment has completed'
    );
  } catch {
    // No answer is no proof: the caller runs the checks.
    return false;
  }
}

/**
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   root?: string,
 *   fetch?: (url: string, init: RequestInit) => Promise<Response>,
 *   spawn?: (cmd: string, args: string[], options: object) => { status: number | null },
 * }} [options]
 * @returns {Promise<number>} exit code
 */
export async function main({
  env = process.env,
  root = ROOT,
  fetch = globalThis.fetch,
  spawn = spawnSync,
} = {}) {
  if (env.VERCEL_ENV === 'production') {
    const head = mergedHead(root);
    if (head && (await passed(head, fetch))) {
      console.log(`verify: skipped, these files passed on the pull request (${head})`);
      return 0;
    }
  }
  // Node leaves one core free, which on Vercel's two is one test file at a time.
  const jobs = `--test-concurrency=${availableParallelism()}`;
  const { status } = spawn('npm', ['run', 'verify'], {
    cwd: root,
    env: { ...env, TEST_ARGS: jobs },
    stdio: 'inherit',
  });
  return status ?? 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(await main());
}
