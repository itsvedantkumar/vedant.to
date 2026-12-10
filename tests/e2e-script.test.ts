// scripts/e2e.mjs decides whether the browser test runs in a build. A
// production build must skip it (a CMS save is never held back), and a build
// that has not run `next build` must fail rather than test nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../scripts/e2e.mjs';

function tempRoot(t: { after: (fn: () => void) => void }): string {
  const root = mkdtempSync(join(tmpdir(), 'e2e-script-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function recordingSpawn(status: number) {
  const calls: string[][] = [];
  const spawn = (cmd: string, args: string[]) => {
    calls.push([cmd, ...args]);
    return { status };
  };
  return { calls, spawn };
}

test('a production build skips the browser test and spawns nothing', (t) => {
  const root = tempRoot(t);
  mkdirSync(join(root, '.next'));
  writeFileSync(join(root, '.next', 'BUILD_ID'), 'x');
  const log = t.mock.method(console, 'log', () => {});
  const { calls, spawn } = recordingSpawn(1);
  assert.equal(main({ env: { VERCEL: '1', VERCEL_ENV: 'production' }, root, spawn }), 0);
  assert.deepEqual(calls, []);
  assert.match(
    String(log.mock.calls[0]?.arguments[0]),
    /^e2e: skipped on production builds/
  );
});

test('a preview build without a build fails with the reason', (t) => {
  const root = tempRoot(t);
  const error = t.mock.method(console, 'error', () => {});
  const { calls, spawn } = recordingSpawn(0);
  assert.equal(main({ env: { VERCEL: '1', VERCEL_ENV: 'preview' }, root, spawn }), 1);
  assert.deepEqual(calls, []);
  assert.equal(error.mock.calls[0]?.arguments[0], 'e2e: run npm run build first');
});

test('a preview build runs the browser test and returns its status', (t) => {
  const root = tempRoot(t);
  mkdirSync(join(root, '.next'));
  writeFileSync(join(root, '.next', 'BUILD_ID'), 'x');
  const { calls, spawn } = recordingSpawn(3);
  assert.equal(main({ env: { VERCEL: '1', VERCEL_ENV: 'preview' }, root, spawn }), 3);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes('tests/e2e/site.test.ts'));
});
