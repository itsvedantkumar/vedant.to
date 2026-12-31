/**
 * legacy-content.mjs
 *
 * What a page of the legacy archive says, as opposed to how it is built: its
 * text, the links, images, embeds and media it carries, and its JSON-LD, each
 * in document order. Two versions of a page with equal extracts show a reader
 * the same content, which is the invariant scripts/legacy-static.mjs keeps
 * while it takes the Framer runtime out from under the markup.
 *
 * A tokenizer, not a DOM: the archive is machine-written HTML, and this only
 * needs tags, attributes and text, in order.
 */

import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { join, sep } from 'node:path';

/**
 * Elements whose body is not content: never shown as text, or, for <form>,
 * input the archive no longer takes (scripts/legacy-static.mjs removes forms).
 */
const SKIPPED = new Set(['script', 'style', 'template', 'noscript', 'form']);

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };

export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, ref) => {
    if (ref[0] === '#') {
      const hex = ref[1] === 'x' || ref[1] === 'X';
      return String.fromCodePoint(
        hex ? parseInt(ref.slice(2), 16) : Number(ref.slice(1))
      );
    }
    return NAMED[ref.toLowerCase()] ?? whole;
  });
}

/** Attributes of one start tag, names lowercased, values entity-decoded. */
export function parseAttributes(tag) {
  const attrs = {};
  const body = tag.replace(/^<[^\s/>]+/, '').replace(/\/?>$/, '');
  for (const m of body.matchAll(
    /([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g
  )) {
    attrs[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return attrs;
}

/** A start or end tag, a comment, or a run of text. */
const TOKEN = /<!--[\s\S]*?-->|<\/?[a-zA-Z][^\s/>]*(?:"[^"]*"|'[^']*'|[^'">])*>|[^<]+|</g;

/**
 * The content of one page.
 *
 *   text    every text node outside script/style/template/noscript/form, each with
 *           its whitespace collapsed, joined by single spaces
 *   links   href of every <a>
 *   images  src and srcset of every <img>, srcset of every <source>
 *   embeds  src of every <iframe>
 *   media   src of every <audio>, <video> and <source>
 *   jsonLd  body of every application/ld+json script
 */
export function extractContent(html) {
  const text = [];
  const links = [];
  const images = [];
  const embeds = [];
  const media = [];
  const jsonLd = [];
  TOKEN.lastIndex = 0;
  let m;
  while ((m = TOKEN.exec(html))) {
    const tok = m[0];
    if (tok.startsWith('<!--') || tok.startsWith('</')) continue;
    if (tok[0] === '<' && tok.length > 1) {
      const name = tok
        .slice(1)
        .match(/^[^\s/>]+/)[0]
        .toLowerCase();
      const attrs = parseAttributes(tok);
      if (SKIPPED.has(name)) {
        // Skipped bodies end at the first matching end tag, whatever they hold.
        const close = new RegExp(`</${name}\\s*>`, 'ig');
        close.lastIndex = TOKEN.lastIndex;
        const end = close.exec(html);
        const stop = end ? end.index : html.length;
        if (name === 'script' && attrs.type === 'application/ld+json') {
          jsonLd.push(html.slice(TOKEN.lastIndex, stop).trim());
        }
        TOKEN.lastIndex = end ? close.lastIndex : html.length;
        continue;
      }
      if (name === 'a' && 'href' in attrs) links.push(attrs.href);
      if (name === 'img') {
        if ('src' in attrs) images.push(attrs.src);
        if ('srcset' in attrs) images.push(attrs.srcset);
      }
      if (name === 'source' && 'srcset' in attrs) images.push(attrs.srcset);
      if (name === 'iframe' && 'src' in attrs) embeds.push(attrs.src);
      if ((name === 'audio' || name === 'video' || name === 'source') && 'src' in attrs) {
        media.push(attrs.src);
      }
      continue;
    }
    const t = decodeEntities(tok).replace(/\s+/g, ' ').trim();
    if (t) text.push(t);
  }
  return { text: text.join(' '), links, images, embeds, media, jsonLd };
}

/**
 * Reverses recorded runtime fills on a page's extract.
 *
 * A fill is a fragment the Framer runtime replaced at load (a dictionary card,
 * a click-to-play video facade) that the static archive now ships already
 * replaced: `{ index, before, after }`, where before and after are the
 * extractContent() of the fragment and `index` counts, per list field, the
 * entries the page held ahead of it. Applied in document order, swapping each
 * `after` back for its `before` gives what the server-rendered page said,
 * which is what the baseline fingerprinted. A fill that is not where it was
 * recorded throws, because then the page no longer says what it did.
 */
export function undoFills(content, fills) {
  const out = { ...content };
  for (const { page, index, before, after } of fills) {
    if (after.text !== before.text) {
      const at = out.text.indexOf(after.text);
      if (at === -1 || at !== out.text.lastIndexOf(after.text)) {
        throw new Error(`${page}: filled text is not on the page exactly once`);
      }
      out.text =
        out.text.slice(0, at) + before.text + out.text.slice(at + after.text.length);
    }
    for (const field of Object.keys(out)) {
      if (field === 'text') continue;
      const at = index[field];
      const here = out[field].slice(at, at + after[field].length);
      if (JSON.stringify(here) !== JSON.stringify(after[field])) {
        throw new Error(`${page}: filled ${field} not found on the page`);
      }
      out[field] = [
        ...out[field].slice(0, at),
        ...before[field],
        ...out[field].slice(at + after[field].length),
      ];
    }
  }
  return out;
}

const sha = (value) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32);

/** extractContent() reduced to `<count>:<digest>` per field, for a fixture. */
export function fingerprint(content) {
  return Object.fromEntries(
    Object.entries(content).map(([k, v]) => [k, `${v.length}:${sha(v)}`])
  );
}

// Cloudflare's bot detection appends this inline challenge script to proxied
// HTML at the edge (the archive CSP blocks it); it is not part of the bake.
const CF_CHALLENGE =
  /<script>\(function\(\)\{function c\(\)\{[\s\S]*?__CF\$cv\$params[\s\S]*?<\/script>/;

/** A served archive page with the edge's own injections removed. */
export function stripEdgeInjections(html) {
  return html.replace(CF_CHALLENGE, '');
}

/** Every page of the archive, as paths relative to `siteDir`, sorted. */
export function archivePages(siteDir) {
  const out = [];
  const walk = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(join(dir, entry.name), r);
      else if (entry.name.endsWith('.html')) out.push(r);
    }
  };
  walk(siteDir, '');
  return out.sort();
}

/**
 * The file under `dir` that holds the page at `route` (`/blog/x` → `blog/x.html`).
 * A route comes from the mirrored origin's sitemap, percent-decoded: one that
 * would leave `dir` throws, so the mirror writes nowhere else.
 */
export function pageFile(dir, route) {
  const name = route === '/' ? 'index' : route.replace(/^\//, '').replace(/\/$/, '');
  const file = join(dir, `${name}.html`);
  if (!file.startsWith(dir + sep) || /[\\\0]/.test(route)) {
    throw new Error(`route outside the archive: ${JSON.stringify(route)}`);
  }
  return file;
}
