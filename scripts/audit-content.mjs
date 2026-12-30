#!/usr/bin/env node
/**
 * audit-content.mjs
 *
 * The content gate. Reads every entry of every collection in
 * keystatic.config.ts with Keystatic's own reader, drafts included, so an
 * entry passes exactly when the build (and the CMS) can read it back. Also
 * fails Markdoc code in a body (`{% $name %}`, `{% fn() %}`), which reads back
 * as an object the page render crashes on, a redacted tag that holds more than
 * its sealed line, and any image the CMS would
 * replace with the text "Missing image" the next time the entry is saved: one
 * that is not a CMS upload, or whose original is missing from public/images/.
 *
 * Usage:
 *   node scripts/audit-content.mjs                    # audit the repo
 *   node scripts/audit-content.mjs --root <dir>       # audit another tree
 *   node scripts/audit-content.mjs --watch            # re-audit on every save
 *   node scripts/audit-content.mjs content/posts/x.mdoc  # print one file's issues
 *
 * Exits 1 when any entry has an issue.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createReader } from '@keystatic/core/reader';
import config from '../keystatic.config.ts';
import { cmsImagePath } from '../lib/asset-path.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const FIX_HINT =
  'Hand-edited Markdoc? `npm run fix-content` repairs loose lists and images glued to text.';

/**
 * @typedef {{ file: string, message: string, severity: 'error', fixable: boolean }} Issue
 * `file` is relative to the audited root, `/`-separated. `fixable` marks a
 * body that Keystatic cannot read back, the only failure `fix-content` repairs.
 */

/** The redacted tag as the CMS writes it: the sealed line and nothing else. */
const REDACTED_TAG = /\{%\s*redacted\s+line="[^"]*"\s*\/%\}/g;

const errorMessage = (err) => (err instanceof Error ? err.message : String(err));

/** Every node of a resolved document value, depth first. */
function* nodes(children) {
  for (const node of children ?? []) {
    yield node;
    yield* nodes(node.children);
  }
}

/**
 * Directories under the root that a collection's CMS uploads land in, and the
 * keys of the fields that hold a single upload.
 */
function imageFields(collection) {
  const dirs = [];
  const assetKeys = [];
  for (const [key, field] of Object.entries(collection.schema)) {
    if (field.formKind === 'asset') {
      dirs.push(field.directory);
      assetKeys.push(key);
    } else if (field.formKind === 'content' && Array.isArray(field.directories)) {
      dirs.push(...field.directories);
    }
  }
  return { dirs: [...new Set(dirs)], assetKeys };
}

/**
 * Audits every entry under `root` against keystatic.config.ts.
 * @param {string} root
 * @returns {Promise<{ entries: number, issues: Issue[] }>}
 */
export async function auditContent(root) {
  const reader = createReader(root, config);
  /** @type {Issue[]} */
  const issues = [];
  let entries = 0;

  for (const [name, collection] of Object.entries(config.collections)) {
    const contentField = collection.format?.contentField;
    const ext = contentField ? '.mdoc' : '.yaml';
    const { dirs, assetKeys } = imageFields(collection);

    for (const slug of await reader.collections[name].list()) {
      entries++;
      const file = collection.path.replace('*', () => slug) + ext;
      const fail = (message, fixable = false) =>
        issues.push({ file, message, severity: 'error', fixable });

      // Frontmatter (or YAML) first, then the body on its own, so only a body
      // failure is reported as one fix-content can repair.
      let entry;
      try {
        entry = await reader.collections[name].read(slug);
      } catch (err) {
        fail(errorMessage(err));
        continue;
      }
      if (!entry) continue;
      let body = [];
      if (contentField) {
        try {
          body = await entry[contentField]();
        } catch (err) {
          fail(`${errorMessage(err)}\n${FIX_HINT}`, true);
          continue;
        }
      }

      const srcs = assetKeys.map((key) => entry[key]);
      let markdocCode = false;
      let redactedBlocks = 0;
      for (const node of nodes(body)) {
        if (node.type === 'image') srcs.push(node.src);
        if (node.component === 'redacted') redactedBlocks++;
        // A Markdoc variable or function reads back as an object, not text,
        // and the page render crashes on it.
        if (!Array.isArray(node.children) && typeof node.text !== 'string')
          markdocCode = true;
      }
      if (markdocCode) {
        fail(
          'Text like {% $name %} or {% fn() %} is Markdoc code, which the page cannot show, ' +
            'so the build would fail. Remove it, or put it in a code block.'
        );
      }
      // The reader checks the line but ignores a second attribute and words
      // between the tags. A tag quoted in a code block only adds to the count.
      if (redactedBlocks > 0) {
        const source = fs.readFileSync(path.join(root, file), 'utf8');
        if (redactedBlocks > (source.match(REDACTED_TAG) ?? []).length) {
          fail(
            'A redacted tag may hold only its sealed line: {% redacted line="r1.…" /%}. ' +
              'Words in another attribute or between its tags are public. Remove them.'
          );
        }
      }
      const folders = dirs.map((d) => `${d}/${slug}/`).join(' or ');
      for (const src of srcs) {
        if (typeof src !== 'string') continue;
        const rel = cmsImagePath(src);
        if (rel === null) {
          fail(
            `Image ${src} is not a CMS upload: the CMS keeps only images added through it, ` +
              'so it would replace this one with the text "Missing image" on the next save. ' +
              'Add the image in the CMS instead.'
          );
          continue;
        }
        // The CMS loads an entry's images from <dir>/<entry slug>/ only.
        if (!rel.startsWith(`${slug}/`)) {
          fail(
            `Image ${rel} is in another entry's folder: the CMS only loads this entry's images ` +
              `from ${folders}, so it would replace it with the text "Missing image" on the next save. ` +
              'Move the file there and update the reference.'
          );
          continue;
        }
        if (dirs.some((dir) => fs.existsSync(path.join(root, dir, rel)))) continue;
        fail(
          `Image ${rel} is on the asset host but missing from ${dirs.map((d) => `${d}/`).join(' or ')}: ` +
            'the CMS would replace it with the text "Missing image" on the next save. Restore the file.'
        );
      }
    }
  }
  return { entries, issues };
}

// ── output helpers ─────────────────────────────────────────────────────────

const RESET = '\x1b[0m';
const RED = '\x1b[31m';
const CYAN = '\x1b[36m';
const GREEN = '\x1b[32m';
const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';

/** Prints the issues of each file, or only of `only` when given. */
function printReport({ entries, issues }, only) {
  const shown = only ? issues.filter((i) => i.file === only) : issues;
  const byFile = Map.groupBy(shown, (i) => i.file);
  if (only && !byFile.size) console.log(`${GREEN}✓${RESET} ${only}`);
  for (const [file, fileIssues] of byFile) {
    console.log(`\n${BOLD}${file}${RESET}`);
    for (const { message } of fileIssues) {
      const [first, ...rest] = message.split('\n');
      console.log(`  ${RED}error${RESET} ${first}`);
      for (const line of rest) console.log(`        ${DIM}${line}${RESET}`);
    }
  }
  console.log(
    `\n${DIM}audit-content: ${entries} entries, ${issues.length} issue(s)${issues.length === 0 ? ` ${GREEN}✓${RESET}` : ''}${RESET}`
  );
}

// ── CLI ────────────────────────────────────────────────────────────────────

if (
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const args = process.argv.slice(2);
  const rootFlag = args.indexOf('--root');
  const root = rootFlag === -1 ? REPO_ROOT : path.resolve(args[rootFlag + 1]);
  const target = args.find((a) => a.endsWith('.mdoc'));
  const only = target
    ? path.relative(root, path.resolve(target)).split(path.sep).join('/')
    : undefined;

  if (args.includes('--watch')) {
    const contentDir = path.join(root, 'content');
    console.log(`${CYAN}audit-content watching ${contentDir}...${RESET}`);
    printReport(await auditContent(root), only);
    let running = Promise.resolve();
    // Node 20+ supports recursive watch natively on all platforms.
    fs.watch(contentDir, { recursive: true }, (_event, filename) => {
      if (!filename || !/\.(mdoc|yaml)$/.test(filename)) return;
      running = running.then(async () => {
        console.log(`\n${CYAN}[changed]${RESET} content/${filename}`);
        printReport(await auditContent(root), only);
      });
    });
  } else {
    const result = await auditContent(root);
    printReport(result, only);
    if (result.issues.length > 0) process.exitCode = 1;
  }
}
