// Covers scripts/audit-content.mjs: the gate is Keystatic's own reader, so an
// entry passes exactly when Keystatic can read it back, and a CMS image whose
// original is missing from public/images/ fails (the CMS would replace it with
// "Missing image" on the next save). Each case writes a fixture tree into a
// temp root and runs the script with --root; the repo's content/ is never read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { site } from '@/site.config.mjs';
import { sealLine } from '@/lib/redact-line.mjs';
import { auditContent } from '../scripts/audit-content.mjs';

const script = fileURLToPath(new URL('../scripts/audit-content.mjs', import.meta.url));

/** Writes `files` (path relative to root → content) into a new temp root. */
function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'audit-content-'));
  for (const [rel, content] of Object.entries(files)) {
    const file = join(root, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return root;
}

/** Runs the audit script (`scriptPath`) over a temp root holding `files`. */
function audit(
  files: Record<string, string>,
  scriptPath = script
): { status: number | null; stdout: string } {
  const root = fixture(files);
  try {
    const res = spawnSync(process.execPath, [scriptPath, '--root', root], {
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

// Keystatic's editor loads a post's images from <dir>/<entry slug>/ only; a
// file under another entry's folder (a post renamed by hand) is "Missing image".
test("a body image in another entry's folder fails", () => {
  const res = audit({
    'content/posts/new-slug.mdoc':
      dated() + `\n![](${site.assetsUrl}/i/old-slug/a.png)\n`,
    'public/images/posts/old-slug/a.png': 'x',
  });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /old-slug\/a\.png/);
  assert.match(res.stdout, /another entry's folder/);
});

test("a cover in another entry's folder fails", () => {
  const res = audit({
    'content/posts/new-slug.mdoc':
      dated(`coverImage: ${site.assetsUrl}/i/old-slug/cover.png\n`) + '\nBody.\n',
    'public/images/posts/old-slug/cover.png': 'x',
  });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /another entry's folder/);
});

test('an entry whose slug contains $& is reported under its own file name', () => {
  const res = audit({ 'content/posts/cash-$&-x.mdoc': dated() + '\n- one\n\n- two\n' });
  assert.equal(res.status, 1);
  assert.ok(res.stdout.includes('content/posts/cash-$&-x.mdoc'), res.stdout);
});

// Keystatic reads a Markdoc variable or function back as an object instead of
// text, and the page render then crashes in prerender with a stack trace.
test('Markdoc code in the body fails with a readable message', () => {
  for (const code of ['{% $name %}', '{% fn() %}']) {
    const res = audit({
      'content/posts/code.mdoc': dated() + `\nHello ${code}, welcome\n`,
    });
    assert.equal(res.status, 1, code);
    assert.match(res.stdout, /Markdoc code/, code);
  }
});

// The CMS can keep only images uploaded through it: it replaces any other
// image with the text "Missing image" on the next save.
test('a body image outside the CMS prefix fails', () => {
  const res = audit({
    'content/posts/linked.mdoc': dated() + '\n![diagram](https://example.com/d.png)\n',
  });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /https:\/\/example\.com\/d\.png is not a CMS upload/);
});

test('only body failures are fixable and carry the fix-content hint', async () => {
  const root = fixture({
    'content/posts/loose.mdoc': dated() + '\n- one\n\n- two\n',
    'content/posts/undated.mdoc': frontmatter('') + '\n- a\n  - b\n',
    'content/posts/missing.mdoc': dated() + `\n![](${site.assetsUrl}/i/missing/a.png)\n`,
  });
  try {
    const byFile = Object.fromEntries(
      (await auditContent(root)).issues.map((i) => [i.file, i])
    );
    assert.deepEqual(Object.keys(byFile).sort(), [
      'content/posts/loose.mdoc',
      'content/posts/missing.mdoc',
      'content/posts/undated.mdoc',
    ]);
    assert.equal(byFile['content/posts/loose.mdoc'].fixable, true);
    assert.match(byFile['content/posts/loose.mdoc'].message, /npm run fix-content/);
    for (const file of ['content/posts/undated.mdoc', 'content/posts/missing.mdoc']) {
      assert.equal(byFile[file].fixable, false, file);
      assert.doesNotMatch(byFile[file].message, /fix-content/, file);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the CLI runs when started through a symlinked path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-link-'));
  try {
    const link = join(dir, 'audit-content.mjs');
    symlinkSync(script, link);
    const res = audit(
      { 'content/posts/loose.mdoc': dated() + '\n- one\n\n- two\n' },
      link
    );
    assert.equal(res.status, 1, res.stdout);
    assert.match(res.stdout, /loose\.mdoc/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The repo is public: words typed into the tag by hand must stop the build.
test('plain words in a redacted tag fail with a readable message', () => {
  for (const tag of ['{% redacted line="plain words" /%}', '{% redacted /%}']) {
    const res = audit({ 'content/posts/leak.mdoc': dated() + `\n${tag}\n` });
    assert.equal(res.status, 1, tag);
    assert.match(res.stdout, /must hold a sealed line/, tag);
  }
});

test('plain words beside a sealed line fail too, a tag quoted in code does not', async () => {
  const line = await sealLine('hidden');
  const good = `{% redacted line="${line}" /%}`;
  for (const tag of [
    `{% redacted line="${line}" text="plain words" /%}`,
    `{% redacted "plain words" line="${line}" /%}`,
    `{% redacted line="${line}" %}\nplain words\n{% /redacted %}`,
    `${good}\n\n{% redacted line="${line}" text="plain words" /%}`,
  ]) {
    const res = audit({ 'content/posts/leak.mdoc': dated() + `\n${tag}\n` });
    assert.equal(res.status, 1, tag);
    assert.match(res.stdout, /may hold only its sealed line/, tag);
  }
  const quoted = `\n${good}\n\n\`\`\`\n{% redacted line="…" text="x" /%}\n\`\`\`\n`;
  const res = audit({ 'content/posts/fine.mdoc': dated() + quoted });
  assert.equal(res.status, 0, res.stdout);
});
