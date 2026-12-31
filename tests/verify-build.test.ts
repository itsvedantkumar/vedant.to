// scripts/verify-build.mjs decides whether a build runs `npm run verify`. Only
// one case may skip it: a production build of a merge whose files are exactly
// those of the pull request's head, whose own build Vercel reported green.
// Everything else, doubt included, runs the checks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../scripts/verify-build.mjs';

type T = { after: (fn: () => void) => void; mock: { method: typeof test.mock.method } };

/** A repository whose HEAD merges the branch `pr`; `behind` moves main on first. */
function mergedRepo(t: T, { behind = false } = {}): { root: string; head: string } {
  const root = mkdtempSync(join(tmpdir(), 'verify-build-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args],
      { cwd: root, encoding: 'utf8', stdio: 'pipe' }
    ).trim();
  const commit = (file: string) => {
    writeFileSync(join(root, file), file);
    git('add', file);
    git('commit', '-qm', file);
  };
  git('init', '-qb', 'main');
  commit('a');
  git('checkout', '-qb', 'pr');
  commit('b');
  const head = git('rev-parse', 'HEAD');
  git('checkout', '-q', 'main');
  if (behind) commit('c');
  git('merge', '-q', '--no-ff', '-m', 'merge', 'pr');
  return { root, head };
}

const GREEN = {
  context: 'Vercel',
  state: 'success',
  description: 'Deployment has completed',
  creator: { login: 'vercel[bot]' },
};

/** Runs main() with GitHub answering `statuses` and `npm run verify` exiting 7. */
async function run(
  t: T,
  root: string,
  statuses: unknown,
  env: Record<string, string> = { VERCEL_ENV: 'production' }
) {
  t.mock.method(console, 'log', () => {});
  const asked: string[] = [];
  const spawned: string[] = [];
  const code = await main({
    env,
    root,
    fetch: async (url: string) => {
      asked.push(url);
      if (statuses instanceof Error) throw statuses;
      return typeof statuses === 'number'
        ? new Response('', { status: statuses })
        : Response.json(statuses ?? {});
    },
    spawn: (cmd: string, args: string[]) => {
      spawned.push([cmd, ...args].join(' '));
      return { status: 7 };
    },
  });
  return { code, asked, verified: spawned.includes('npm run verify') };
}

test('a merge of exactly what a green pull request held is not checked twice', async (t) => {
  const { root, head } = mergedRepo(t);
  const r = await run(t, root, [GREEN]);
  assert.equal(r.verified, false);
  assert.equal(r.code, 0);
  assert.equal(r.asked.length, 1);
  assert.ok(r.asked[0].endsWith(`/commits/${head}/statuses`), r.asked[0]);
});

test('a merge into a main that had moved on is checked: no build saw that mix', async (t) => {
  const r = await run(t, mergedRepo(t, { behind: true }).root, [GREEN]);
  assert.equal(r.verified, true);
  assert.equal(r.code, 7, 'the checks decide the build');
});

test('a direct commit, such as a CMS save, is checked', async (t) => {
  const { root } = mergedRepo(t);
  execFileSync('git', ['checkout', '-q', 'pr'], { cwd: root, stdio: 'pipe' });
  assert.equal((await run(t, root, [GREEN])).verified, true);
});

test('a preview build is always checked', async (t) => {
  const { root } = mergedRepo(t);
  const r = await run(t, root, [GREEN], { VERCEL_ENV: 'preview' });
  assert.equal(r.verified, true);
  assert.deepEqual(r.asked, []);
});

test('without a green Vercel status from Vercel itself the merge is checked', async (t) => {
  const { root } = mergedRepo(t);
  for (const statuses of [
    [],
    undefined,
    [{ ...GREEN, state: 'failure' }],
    [{ ...GREEN, state: 'pending' }],
    // Newest first: a green build that later failed on a rebuild.
    [{ ...GREEN, state: 'failure' }, GREEN],
    // Vercel reports a build it skipped as a success too.
    [{ ...GREEN, description: 'Canceled by Ignored Build Step' }],
    [{ ...GREEN, context: 'Vercel Preview Comments' }],
    [{ ...GREEN, creator: { login: 'someone' } }],
    403,
    500,
    new Error('no network'),
  ]) {
    const r = await run(t, root, statuses);
    assert.equal(r.verified, true, String(JSON.stringify(statuses)));
  }
});

test('a build without git history is checked', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'verify-build-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal((await run(t, root, [GREEN])).verified, true);
});
