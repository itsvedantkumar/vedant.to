// Covers scripts/audit-content.mjs: the gate is Keystatic's own reader, so an
// entry passes exactly when Keystatic can read it back, and a CMS image whose
// original is missing from public/images/ fails (the CMS would replace it with
// "Missing image" on the next save). Each case writes a fixture tree into a
// temp root and runs the script with --root; the repo's content/ is never read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { site } from '@/site.config.mjs';

const script = fileURLToPath(new URL('../scripts/audit-content.mjs', import.meta.url));

/** Runs the audit over a temp root holding `files` (path relative to root → content). */
function audit(files: Record<string, string>): { status: number | null; stdout: string } {
  const root = mkdtempSync(join(tmpdir(), 'audit-content-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const file = join(root, rel);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
    }
    const res = spawnSync(process.execPath, [script, '--root', root], {
      encoding: 'utf8',
    });
    return { status: res.status, stdout: res.stdout + res.stderr };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const auditExitCode = (relPath: string, source: string) =>
  audit({ [join('content', relPath)]: source }).status;

const frontmatter = (fields: string) => `---\ntitle: A post\n${fields}---\n`;
const dated = (fields = '') => frontmatter(`publishedAt: 2026-01-01\n${fields}`);

test('published post without an excerpt passes', () => {
  assert.equal(auditExitCode('posts/no-excerpt.mdoc', dated() + '\nBody text.\n'), 0);
});

test('published post with an empty excerpt passes', () => {
  assert.equal(
    auditExitCode('posts/empty-excerpt.mdoc', dated("excerpt: ''\n") + '\nBody text.\n'),
    0
  );
});

// All three are what the CMS writes for a nested list, a bullet list followed
// by a numbered list and a Shift+Enter break inside a list item.
test('lists the CMS writes pass', () => {
  for (const body of [
    '- a\n  - b\n    - c\n- d\n',
    '- a\n- b\n\n1. c\n',
    '- a\\\n  b\n- c\n',
  ]) {
    assert.equal(auditExitCode('posts/lists.mdoc', dated() + '\n' + body), 0, body);
  }
});

test('a loose list fails', () => {
  assert.equal(auditExitCode('posts/loose-list.mdoc', dated() + '\n- one\n\n- two\n'), 1);
});

test('an image glued to a text line fails', () => {
  const source = dated() + `\ntext\n![](${site.assetsUrl}/i/a/b.webp)\ntext\n`;
  const res = audit({
    'content/posts/glued.mdoc': source,
    'public/images/posts/a/b.webp': 'x',
  });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /npm run fix-content/);
});

test('a draft is audited too', () => {
  const source = dated('draft: true\n') + '\n- one\n\n- two\n';
  assert.equal(auditExitCode('posts/draft-loose.mdoc', source), 1);
});

test('a post without publishedAt fails', () => {
  assert.equal(auditExitCode('posts/undated.mdoc', frontmatter('') + '\nBody.\n'), 1);
});

test('a daily entry and a quote that Keystatic reads pass', () => {
  const res = audit({
    'content/daily/1-may-2026.mdoc': '---\ndate: 2026-05-01\n---\n\nA day.\n',
    'content/quotes/q.yaml': 'quote: Something said.\n',
  });
  assert.equal(res.status, 0, res.stdout);
});

const images = (slug: string) =>
  dated(`coverImage: ${site.assetsUrl}/i/${slug}/cover.gif\n`) +
  `\n![](${site.assetsUrl}/i/${slug}/a.png)\n\n![](${site.assetsUrl}/i/${slug}/b.JPG)\n`;

test('PNG, JPEG and GIF references pass when their originals exist', () => {
  const res = audit({
    'content/posts/pics.mdoc': images('pics'),
    'public/images/posts/pics/cover.gif': 'x',
    'public/images/posts/pics/a.png': 'x',
    'public/images/posts/pics/b.JPG': 'x',
  });
  assert.equal(res.status, 0, res.stdout);
});

test('a CMS image whose original is missing fails with the "Missing image" message', () => {
  const res = audit({
    'content/posts/pics.mdoc': images('pics'),
    'public/images/posts/pics/cover.gif': 'x',
    'public/images/posts/pics/a.png': 'x',
  });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /pics\/b\.JPG/);
  assert.match(res.stdout, /Missing image/);
});

test('a missing cover original fails', () => {
  const res = audit({
    'content/posts/pics.mdoc': images('pics'),
    'public/images/posts/pics/a.png': 'x',
    'public/images/posts/pics/b.JPG': 'x',
  });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /pics\/cover\.gif/);
});
