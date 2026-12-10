// Covers scripts/check-identity.mjs on CMS uploads: an image under
// public/images/ is the owner's content, so metadata naming the owner (a
// camera's artist field, a GIF comment) must not fail the build, while the
// same bytes in code still do. The script runs in a temp directory that is not
// a git repo, so it walks the tree. GIT_* variables are dropped: a git hook
// sets GIT_DIR, which would point `git ls-files` back at this repo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { site } from '@/site.config.mjs';

const script = fileURLToPath(new URL('../scripts/check-identity.mjs', import.meta.url));
const bytes = Buffer.concat([
  Buffer.from('GIF89a'),
  Buffer.from([0, 0, 0, 0]),
  Buffer.from(`\nArtist: ${site.author}\n`),
]);

const env = { ...process.env };
for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];

function checkIdentity(rel: string): number | null {
  const cwd = mkdtempSync(join(tmpdir(), 'check-identity-'));
  try {
    mkdirSync(dirname(join(cwd, rel)), { recursive: true });
    writeFileSync(join(cwd, rel), bytes);
    return spawnSync(process.execPath, [script], { cwd, env, encoding: 'utf8' }).status;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test('a CMS upload whose metadata names the owner passes', () => {
  assert.equal(checkIdentity('public/images/posts/a/photo.gif'), 0);
  assert.equal(checkIdentity('public/images/daily/a/photo.gif'), 0);
});

test('the same bytes in code fail', () => {
  assert.equal(checkIdentity('lib/leak.ts'), 1);
});

test('a text file under public/images outside the CMS directories fails', () => {
  assert.equal(checkIdentity('public/images/other/leak.txt'), 1);
});
