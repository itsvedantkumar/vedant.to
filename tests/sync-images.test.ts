// Covers when scripts/sync-images-to-r2.mjs runs in the build: it skips
// preview builds and trees without images, and fails a production build that
// has images but cannot upload them. Each case runs main() against a temp
// root, so no real public/images, .env.local or R2 is involved.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '@/scripts/sync-images-to-r2.mjs';

function tempRoot(t: TestContext, withImage: boolean): string {
  const root = mkdtempSync(join(tmpdir(), 'sync-images-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  if (withImage) {
    const dir = join(root, 'public', 'images', 'posts', 'a-post');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'photo.png'), 'not read before the checks');
  }
  return root;
}

function captureOutput(t: TestContext): string[] {
  const lines: string[] = [];
  const push = (...args: unknown[]) => void lines.push(args.join(' '));
  t.mock.method(console, 'log', push);
  t.mock.method(console, 'error', push);
  return lines;
}

test('a non-production Vercel build skips the sync', async (t) => {
  const root = tempRoot(t, true);
  const out = captureOutput(t);
  const code = await main({ env: { VERCEL: '1', VERCEL_ENV: 'preview' }, root });
  assert.equal(code, 0);
  assert.match(out.join('\n'), /skipped/);
});

test('a production build without public/images skips the sync', async (t) => {
  const root = tempRoot(t, false);
  const out = captureOutput(t);
  const code = await main({ env: { VERCEL: '1', VERCEL_ENV: 'production' }, root });
  assert.equal(code, 0);
  assert.match(out.join('\n'), /skipped/);
});

test('a production build with images but no R2 credentials fails', async (t) => {
  const root = tempRoot(t, true);
  const out = captureOutput(t);
  const code = await main({ env: { VERCEL: '1', VERCEL_ENV: 'production' }, root });
  assert.equal(code, 1);
  assert.match(out.join('\n'), /R2/);
});
