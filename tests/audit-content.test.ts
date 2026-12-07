// Covers scripts/audit-content.mjs exit codes: only error-severity findings
// fail the run. The script audits <its repo root>/content, so each case runs a
// copy of scripts/ and site.config.mjs in a temp root with its own content/
// tree; the repo's content/ is never written.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { site } from '@/site.config.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

function auditExitCode(relPath: string, source: string): number | null {
  const root = mkdtempSync(join(tmpdir(), 'audit-content-'));
  try {
    cpSync(join(repoRoot, 'scripts'), join(root, 'scripts'), { recursive: true });
    cpSync(join(repoRoot, 'site.config.mjs'), join(root, 'site.config.mjs'));
    const file = join(root, 'content', relPath);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, source);
    return spawnSync(process.execPath, [join(root, 'scripts', 'audit-content.mjs')], {
      encoding: 'utf8',
    }).status;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const frontmatter = (fields: string) => `---\ntitle: A post\n${fields}---\n`;

test('published post without an excerpt passes', () => {
  const source = frontmatter('publishedAt: 2026-01-01\n') + '\nBody text.\n';
  assert.equal(auditExitCode('posts/no-excerpt.mdoc', source), 0);
});

test('published post with an empty excerpt passes', () => {
  const source = frontmatter("publishedAt: 2026-01-01\nexcerpt: ''\n") + '\nBody text.\n';
  assert.equal(auditExitCode('posts/empty-excerpt.mdoc', source), 0);
});

test('a file with only warnings passes', () => {
  const source =
    frontmatter('publishedAt: 2026-01-01\nexcerpt: Summary.\n') +
    `\ntext\n![](${site.assetsUrl}/i/a/b.webp)\ntext\n`;
  assert.equal(auditExitCode('posts/warn-only.mdoc', source), 0);
});

test('a loose list still fails', () => {
  const source =
    frontmatter('publishedAt: 2026-01-01\nexcerpt: Summary.\n') + '\n- one\n\n- two\n';
  assert.equal(auditExitCode('posts/loose-list.mdoc', source), 1);
});

// The build converts these to .webp and the renderer requests the .webp, so a
// CMS upload of any image type must not fail the audit.
test('PNG/JPEG body images and PNG/GIF covers on the asset host pass', () => {
  const source =
    frontmatter(
      `publishedAt: 2026-01-01\nexcerpt: Summary.\ncoverImage: >-\n  ${site.assetsUrl}/i/x/cover.png\n`
    ) + `\n![](${site.assetsUrl}/i/x/a.png)\n\n![](${site.assetsUrl}/i/x/b.JPG)\n`;
  assert.equal(auditExitCode('posts/png-images.mdoc', source), 0);
  const gifCover = frontmatter(
    `publishedAt: 2026-01-01\nexcerpt: Summary.\ncoverImage: ${site.assetsUrl}/i/x/cover.gif\n`
  );
  assert.equal(auditExitCode('posts/gif-cover.mdoc', gifCover + '\nBody.\n'), 0);
});
