// Covers scripts/normalize-content.mjs: it rewrites only the files the content
// audit rejects, so Markdoc Keystatic reads back (a nested list, a soft break
// the CMS wrote) is never touched, and a loose list is tightened until the
// audit passes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
