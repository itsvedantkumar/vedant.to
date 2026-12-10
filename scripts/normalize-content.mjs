#!/usr/bin/env node
/**
 * normalize-content.mjs
 *
 * Repairs hand-edited .mdoc files whose body Keystatic cannot read back (the
 * issues `scripts/audit-content.mjs` marks fixable). Every other file is left
 * as is, so Markdoc the CMS wrote (nested lists, soft breaks) is never touched.
 * In a failing file:
 *
 * 1. Loose lists (blank lines between same-level list items) → tightened
 * 2. Multi-paragraph list items (indented continuations) → merged into one line
 * 3. Images not isolated by blank lines → surrounded with blank lines
 * 4. Nested sub-lists inside list items → merged into parent with " — " separator
 *
 * Usage:
 *   node scripts/normalize-content.mjs                # mutate failing files in place
 *   node scripts/normalize-content.mjs --dry          # report only, no writes
 *   node scripts/normalize-content.mjs --root <dir>   # another tree
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import {
  isListItem,
  listItemIndent,
  isBlank,
  splitMdoc,
  splitByFencedCode,
} from './lib/mdoc-utils.mjs';
import { auditContent } from './audit-content.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Fix loose lists and multi-paragraph list items.
 *
 * Keystatic's validator wraps each list-item's content in a `paragraph` node
 * whenever the source Markdown is a "loose" list (items separated by blank
 * lines) or a multi-paragraph item (indented continuation blocks). Both
 * produce "Unknown inline node type: paragraph".
 *
 * Strategy:
 * - Between two consecutive list items at the same indent level, collapse
 *   any blank lines so the list becomes "tight".
 * - Indented continuation blocks inside a list item are merged with the
 *   previous line using a single space.
 */
function fixLists(lines) {
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (!isListItem(line)) {
      out.push(line);
      i++;
      continue;
    }

    const indent = listItemIndent(line);
    out.push(line);
    i++;

    // Consume lines that belong to this list item.
    while (i < lines.length) {
      const cur = lines[i];

      if (isBlank(cur)) {
        // Peek past the blank line(s) to decide what follows.
        let j = i + 1;
        while (j < lines.length && isBlank(lines[j])) j++;

        if (j >= lines.length) {
          // EOF — preserve trailing blank line.
          out.push('');
          i = j;
          break;
        }

        const next = lines[j];

        if (isListItem(next) && listItemIndent(next) === indent) {
          // Blank line(s) between same-level items → skip them (tight list).
          i = j;
        } else if (isListItem(next) && listItemIndent(next) > indent) {
          // Blank line before a nested sub-list → also remove it.
          // Keeping this blank makes the OUTER list "loose" (CommonMark spec:
          // a list is loose if any item contains two block elements with a blank
          // line between them), which causes Keystatic's reader to wrap each
          // item's content in a paragraph node, triggering the inline-node error.
          i = j;
        } else if (!isListItem(next) && /^[ \t]{2,}/.test(next)) {
          // Indented continuation paragraph → merge into current item.
          out[out.length - 1] += ' ' + next.trimStart();
          i = j + 1;
        } else {
          // Genuinely different context — preserve the blank line and stop.
          out.push('');
          i = j;
          break;
        }
      } else if (isListItem(cur) && listItemIndent(cur) > indent) {
        // Nested sub-list item: merge into parent item with " — " separator.
        // Keeps the list item flat so Keystatic doesn't wrap it in paragraph nodes.
        const text = cur.replace(/^[ \t]*([-*+]|\d+[.)]) /, '');
        out[out.length - 1] += ' — ' + text;
        i++;
      } else if (!isListItem(cur) && /^[ \t]{2,}/.test(cur)) {
        // Indented continuation without a blank line — merge.
        out[out.length - 1] += ' ' + cur.trimStart();
        i++;
      } else {
        // A new list item at a different indent, or non-list content.
        break;
      }
    }
  }

  return out;
}

/**
 * Ensure every standalone image line is surrounded by blank lines.
 *
 * Keystatic's Markdoc parser treats an image that shares a paragraph with
 * text as an inline node, which the renderer cannot handle. Isolating the
 * image on its own "paragraph" (blank lines on both sides) makes it a block.
 */
function fixImageSpacing(lines) {
  const out = [];

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trimStart();
    // A standalone image: the entire (trimmed) line is one or more ![]() refs.
    const isStandaloneImage =
      trimmed !== '' && /^(!\[[^\]]*\]\([^)]*\)\s*)+$/.test(trimmed);

    if (isStandaloneImage) {
      // Insert blank line before if needed.
      if (out.length > 0 && !isBlank(out[out.length - 1])) out.push('');
      out.push(lines[i]);
      // Insert blank line after if needed (peek ahead).
      if (i + 1 < lines.length && !isBlank(lines[i + 1])) out.push('');
    } else {
      out.push(lines[i]);
    }
  }

  return out;
}

/** Remove runs of more than two consecutive blank lines (cosmetic). */
function collapseExtraBlankLines(lines) {
  const out = [];
  let blanks = 0;
  for (const line of lines) {
    if (isBlank(line)) {
      blanks++;
      if (blanks <= 2) out.push(line);
    } else {
      blanks = 0;
      out.push(line);
    }
  }
  return out;
}

function normalizeBody(body) {
  const segments = splitByFencedCode(body);
  const processed = segments.map((seg) => {
    if (seg.type === 'code') return seg.lines.join('\n');
    let lines = seg.lines;
    lines = fixLists(lines);
    lines = fixImageSpacing(lines);
    lines = collapseExtraBlankLines(lines);
    return lines.join('\n');
  });
  return processed.join('\n');
}

// ── main ───────────────────────────────────────────────────────────────────

/**
 * Rewrites the .mdoc files under `root` whose body the content audit cannot
 * read back. Files rejected for anything else (frontmatter, a missing image
 * original) are left alone. Returns the process exit code: 1 when a file
 * could not be processed.
 * @param {{ root?: string, dry?: boolean }} [options]
 */
export async function main({
  root = REPO_ROOT,
  dry = process.argv.includes('--dry'),
} = {}) {
  const { issues } = await auditContent(root);
  const failing = [...new Set(issues.filter((i) => i.fixable).map((i) => i.file))];
  let fixed = 0;
  let errors = 0;

  for (const rel of failing) {
    const file = path.join(root, rel);
    try {
      const { frontmatter, body } = splitMdoc(fs.readFileSync(file, 'utf8'));
      const normalizedBody = normalizeBody(body);
      if (normalizedBody === body) continue;
      fixed++;
      if (dry) {
        console.log(`[dry] would fix: ${rel}`);
      } else {
        fs.writeFileSync(file, frontmatter + normalizedBody, 'utf8');
        console.log(`fixed: ${rel}`);
      }
    } catch (err) {
      errors++;
      console.error(`error processing ${rel}: ${err.message}`);
    }
  }

  console.log(
    `normalize-content: ${failing.length} failing file(s), fixed ${fixed}${errors ? `, ${errors} error(s)` : ''}`
  );
  return errors > 0 ? 1 : 0;
}

if (
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const rootFlag = process.argv.indexOf('--root');
  process.exitCode = await main(
    rootFlag === -1 ? {} : { root: path.resolve(process.argv[rootFlag + 1]) }
  );
}
