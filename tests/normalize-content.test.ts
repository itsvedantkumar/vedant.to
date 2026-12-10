// Covers scripts/normalize-content.mjs: it rewrites only the files whose body
// Keystatic cannot read back, so Markdoc the CMS wrote (a nested list, a soft
// break) is never touched, not even in a file the audit rejects for another
// reason (a missing image original, a missing date), and a loose list is
// tightened until the audit passes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { site } from '@/site.config.mjs';
import { main } from '../scripts/normalize-content.mjs';
import { auditContent } from '../scripts/audit-content.mjs';

const head = '---\ntitle: A post\npublishedAt: 2026-01-01\n---\n\n';
const valid = {
  'nested.mdoc': head + '- a\n  - b\n    - c\n- d\n',
  'soft-break.mdoc': head + '- a\\\n  b\n- c\n\nline one\\\nline two\n',
};

function fixture(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'normalize-content-'));
  mkdirSync(join(root, 'content', 'posts'), { recursive: true });
  for (const [name, source] of Object.entries(files)) {
    writeFileSync(join(root, 'content', 'posts', name), source);
  }
  const read = (name: string) =>
    readFileSync(join(root, 'content', 'posts', name), 'utf8');
  return { root, read };
}

test('leaves Markdoc that Keystatic reads back byte-identical and tightens a loose list', async () => {
  const { root, read } = fixture({ ...valid, 'loose.mdoc': head + '- one\n\n- two\n' });
  try {
    assert.equal(await main({ root, dry: false }), 0);
    for (const [name, source] of Object.entries(valid))
      assert.equal(read(name), source, name);
    assert.equal(read('loose.mdoc'), head + '- one\n- two\n');
    assert.deepEqual((await auditContent(root)).issues, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('--dry writes nothing', async () => {
  const loose = head + '- one\n\n- two\n';
  const { root, read } = fixture({ 'loose.mdoc': loose });
  try {
    assert.equal(await main({ root, dry: true }), 0);
    assert.equal(read('loose.mdoc'), loose);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const cmsBody = '- a\n  - b\n    - c\n- d\n\nBetween.\n\n- x\\\n  y\n';

test('a file rejected for something other than its body stays byte-identical', async () => {
  const files = {
    'missing-original.mdoc':
      head + `![](${site.assetsUrl}/i/missing-original/a.png)\n\n` + cmsBody,
    'undated.mdoc': '---\ntitle: A post\n---\n\n' + cmsBody,
  };
  const { root, read } = fixture(files);
  try {
    assert.equal((await auditContent(root)).issues.length, 2, 'fixture: both files fail');
    assert.equal(await main({ root, dry: false }), 0);
    for (const [name, source] of Object.entries(files))
      assert.equal(read(name), source, name);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the CLI runs when started through a symlinked path', () => {
  const { root } = fixture({ 'loose.mdoc': head + '- one\n\n- two\n' });
  try {
    const link = join(root, 'normalize-content.mjs');
    symlinkSync(
      fileURLToPath(new URL('../scripts/normalize-content.mjs', import.meta.url)),
      link
    );
    const res = spawnSync(process.execPath, [link, '--dry', '--root', root], {
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /would fix: content\/posts\/loose\.mdoc/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
