// Tiptap JSON → Markdown for exactly the diary editor's schema
// (components/diary/page-editor.tsx). Used by scripts/diary-recover.mjs, so a
// recovered diary is plain Markdown files. Plain ESM for the same reason.

/**
 * @typedef {{ type: string, attrs?: Record<string, unknown>, marks?: { type: string, attrs?: Record<string, unknown> }[], content?: Node[], text?: string }} Node
 */

/** @param {string} text */
function escapeText(text) {
  return text.replace(/[\\*_~[\]`]/g, '\\$&');
}

/** Stops a paragraph's first characters from reading as block syntax. @param {string} line */
function escapeLineStart(line) {
  return line.replace(/^(\d+)\./, '$1\\.').replace(/^([#>+-])/, '\\$1');
}

/** Percent-encodes what would end a Markdown link destination early. @param {string} href */
function percentEncodeBreakers(href) {
  return href.replace(
    /[()<>\s]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`
  );
}

/** @param {Node[] | undefined} nodes */
function inline(nodes) {
  let out = '';
  for (const node of nodes ?? []) {
    if (node.type === 'hardBreak') {
      out += '  \n';
      continue;
    }
    if (node.type !== 'text') {
      out += inline(node.content);
      continue;
    }
    let text = escapeText(node.text ?? '');
    const marks = node.marks ?? [];
    const has = (/** @type {string} */ type) => marks.find((m) => m.type === type);
    if (has('strike')) text = `~~${text}~~`;
    if (has('italic')) text = `*${text}*`;
    if (has('bold')) text = `**${text}**`;
    const link = has('link');
    if (link)
      text = `[${text}](${percentEncodeBreakers(String(link.attrs?.href ?? ''))})`;
    out += text;
  }
  return out;
}

/** @param {Node | undefined} node */
function plainText(node) {
  if (!node) return '';
  if (node.type === 'text') return node.text ?? '';
  return (node.content ?? []).map(plainText).join('');
}

/**
 * @param {string} text
 * @param {string} first prefix for the first line
 * @param {string} rest prefix for every other line
 */
function prefixLines(text, first, rest) {
  return text
    .split('\n')
    .map((line, i) => (i === 0 ? first : rest) + line)
    .join('\n');
}

/**
 * @param {Node} item listItem or taskItem
 * @param {string} marker
 */
function listItem(item, marker) {
  const body = (item.content ?? []).map(block).join('\n');
  // Continuation lines line up under the item's text.
  const indent = ' '.repeat(marker.startsWith('- ') ? 2 : marker.length);
  return prefixLines(body, marker, indent).replace(/[ ]+$/gm, '');
}

/** @param {Node} node */
function block(node) {
  const items = node.content ?? [];
  switch (node.type) {
    case 'paragraph':
      return escapeLineStart(inline(node.content));
    case 'heading': {
      const level = Math.min(Math.max(Number(node.attrs?.level ?? 1), 1), 6);
      return `${'#'.repeat(level)} ${inline(node.content)}`;
    }
    case 'blockquote':
      return prefixLines(blocks(items), '> ', '> ').replace(/^> $/gm, '>');
    case 'bulletList':
      return items.map((item) => listItem(item, '- ')).join('\n');
    case 'orderedList': {
      const start = Number(node.attrs?.start ?? 1);
      return items.map((item, i) => listItem(item, `${start + i}. `)).join('\n');
    }
    case 'taskList':
      return items
        .map((item) => listItem(item, item.attrs?.checked ? '- [x] ' : '- [ ] '))
        .join('\n');
    case 'horizontalRule':
      return '---';
    default:
      return escapeText(plainText(node));
  }
}

/** @param {Node[]} nodes */
function blocks(nodes) {
  return nodes.map(block).join('\n\n');
}

/**
 * @param {Node} doc Tiptap document JSON
 * @returns {string}
 */
export function docToMarkdown(doc) {
  return blocks(doc.content ?? []);
}
