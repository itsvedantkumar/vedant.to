#!/usr/bin/env node
/**
 * legacy-static.mjs
 *
 * Turns the mirrored Framer archive in legacy/site into plain static HTML and
 * CSS: no React, no hydration, no Framer runtime, nothing fetched from a third
 * party on load. The server-rendered markup and its stylesheets already carry
 * every breakpoint (CSS media queries pick one), so the pages render without
 * JavaScript once three things the runtime used to do at load are done here,
 * once, instead:
 *
 *   icons        Phosphor icons arrive by dynamic import into empty
 *                `display:contents` placeholders. Their SVG is baked in.
 *   definitions  Eleven posts open with a dictionary card that asks the
 *                Merriam-Webster API for a word at load. The answer is baked
 *                in, and its pronunciation clip is copied into the archive.
 *   motion       Scroll reveals and text effects start invisible and wait for
 *                the runtime to fade them in. CSS pins them visible.
 *
 *   forms        The message forms posted through the runtime. They are
 *                removed, and with them the archive runs no script at all.
 *
 * Two live widgets had nothing to bake and stay empty: the "Time for me"
 * clock and the homepage status line.
 *
 * The bake runs the real runtime (system Chrome over CDP) against each page as
 * it is on disk. Framer's assets come from legacy/assets when the mirror left
 * them there, else from the live archive under /fr-mirr/. Only pages that
 * still carry the runtime are baked, so running it again changes nothing;
 * scripts/legacy-mirror.mjs runs it after every mirror.
 *
 * Content is pinned by legacy/content-baseline.json: a fingerprint of every
 * page's text, links, images, embeds, media and JSON-LD as the bake found it,
 * plus the exact text each definition card swapped in.
 * tests/legacy-archive.test.ts holds the archive to it.
 *
 * Usage:
 *   node scripts/legacy-static.mjs                # bake what still needs it
 *   node scripts/legacy-static.mjs --check [rev]  # diff content against rev (HEAD)
 *
 * Env: CHROME overrides the browser binary.
 */

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { site } from '../site.config.mjs';
import * as prettier from 'prettier';
import {
  archivePages,
  extractContent,
  fingerprint,
  undoFills,
} from './lib/legacy-content.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SITE_DIR = join(ROOT, 'legacy/site');
const BASELINE = join(ROOT, 'legacy/content-baseline.json');
const ASSETS_DIR = join(ROOT, 'legacy/assets');
const ORIGIN = site.legacyUrl;
const AUDIO_DIR = 'audio';
/** Framer's three breakpoints; each renders a different set of variants. */
const WIDTHS = [1440, 1000, 390];
const SETTLE_MS = 12000;

const log = (...a) => console.log('[legacy-static]', ...a);

// --- baseline and check --------------------------------------------------------

const git = (...args) =>
  execFileSync('git', ['-C', ROOT, ...args], { maxBuffer: 256 << 20 });

function pagesAt(rev) {
  return git('ls-tree', '-r', '-z', '--name-only', rev, '--', 'legacy/site')
    .toString('utf8')
    .split('\0')
    .filter((p) => p.endsWith('.html'))
    .map((p) => p.slice('legacy/site/'.length))
    .sort();
}

const readAt = (rev, page) => git('show', `${rev}:legacy/site/${page}`).toString('utf8');

function readBaseline() {
  return JSON.parse(readFileSync(BASELINE, 'utf8'));
}

/** Written the way the repo's formatter would, so a fresh bake passes format:check. */
async function writeBaseline(baseline) {
  const options = (await prettier.resolveConfig(BASELINE)) ?? {};
  writeFileSync(
    BASELINE,
    await prettier.format(JSON.stringify(baseline), { ...options, filepath: BASELINE })
  );
}

function checkMode(rev) {
  const { fills } = readBaseline();
  const before = pagesAt(rev);
  const after = archivePages(SITE_DIR);
  let bad = 0;
  if (before.join('\n') !== after.join('\n')) {
    bad++;
    console.error(`page set differs from ${rev}`);
  }
  for (const page of before.filter((p) => after.includes(p))) {
    const was = extractContent(readAt(rev, page));
    const now = undoFills(
      extractContent(readFileSync(join(SITE_DIR, page), 'utf8')),
      fills.filter((f) => f.page === page)
    );
    for (const field of Object.keys(was)) {
      const a = JSON.stringify(was[field]);
      const b = JSON.stringify(now[field]);
      if (a === b) continue;
      bad++;
      let i = 0;
      while (a[i] === b[i]) i++;
      console.error(`${page} ${field} differs at ${i}:`);
      console.error(`  ${rev}: …${a.slice(Math.max(0, i - 60), i + 120)}`);
      console.error(`  now : …${b.slice(Math.max(0, i - 60), i + 120)}`);
    }
  }
  console.log(
    bad
      ? `legacy-static: ${bad} difference(s) against ${rev}`
      : `legacy-static: ${before.length} pages carry the same text, links, images, embeds, media and JSON-LD as ${rev}` +
          (fills.length ? ` (${fills.length} recorded fill(s) reversed)` : '')
  );
  process.exit(bad ? 1 : 0);
}

// --- a minimal CDP client --------------------------------------------------------

function chromePath() {
  if (process.env.CHROME) return process.env.CHROME;
  const known = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
  const found = known.find((p) => existsSync(p));
  if (!found) throw new Error('no Chrome found; set CHROME to its binary');
  return found;
}

async function launchChrome() {
  const profile = mkdtempSync(join(tmpdir(), 'legacy-static-'));
  const proc = spawn(
    chromePath(),
    [
      '--headless=new',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--mute-audio',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  );
  const wsUrl = await new Promise((resolveUrl, reject) => {
    let buf = '';
    proc.stderr.on('data', (d) => {
      buf += d;
      const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) resolveUrl(m[1]);
    });
    proc.on('exit', () => reject(new Error('chrome exited before it was ready')));
  });
  const ws = new WebSocket(wsUrl);
  await new Promise((r, j) => {
    ws.addEventListener('open', r, { once: true });
    ws.addEventListener('error', j, { once: true });
  });
  let seq = 0;
  const pending = new Map();
  const listeners = new Set();
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { ok, fail } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) fail(new Error(`${msg.error.message} (${msg.error.code})`));
      else ok(msg.result);
    } else if (msg.method) for (const l of listeners) l(msg);
  });
  const send = (method, params = {}, sessionId) =>
    new Promise((ok, fail) => {
      const id = ++seq;
      pending.set(id, { ok, fail });
      ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  return {
    send,
    listen: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
    close: () => {
      ws.close();
      proc.kill();
    },
  };
}

// --- capture -------------------------------------------------------------------

const CONTAINER = /<div class="framer-[A-Za-z0-9]+-container[^"]*"[^>]*>/g;
const ICON_SLOT = '<div style="display:contents"></div>';
const DEFINITION_CARD =
  /<div style="[^"]*"><p style="color:#999999">No definition found for <strong>[^<]*<\/strong>\.<\/p><\/div>/y;

/**
 * The YouTube cards are a facade: a thumbnail and a play button that swap in a
 * hidden player on click. The player is shown directly instead, and the
 * thumbnail, which no one would see, goes.
 */
const PLAYER =
  /<img decoding="async" src="https:\/\/i\.ytimg\.com\/[^"]*"[^>]*>(<iframe [^>]*title="Youtube Video"[^>]*><\/iframe>)<button aria-label="Play"[^>]*>[\s\S]*?<\/button>/g;

/**
 * Everything the runtime filled in or swapped at load, in document order: an
 * icon slot directly inside a component container, a dictionary card that
 * still says it found nothing, and a YouTube facade (whose replacement needs
 * no runtime and is carried as `value`).
 */
function slotsOf(html) {
  const slots = [];
  let i = 0;
  for (const m of html.matchAll(CONTAINER)) {
    const id = i++;
    let at = m.index + m[0].length;
    if (html.startsWith('<!--$-->', at)) at += '<!--$-->'.length;
    if (html.startsWith(ICON_SLOT, at)) {
      slots.push({ id, kind: 'icon', at, length: ICON_SLOT.length });
      continue;
    }
    DEFINITION_CARD.lastIndex = at;
    const card = DEFINITION_CARD.exec(html);
    if (card) slots.push({ id, kind: 'definition', at, length: card[0].length });
  }
  let p = 0;
  for (const m of html.matchAll(PLAYER)) {
    slots.push({
      id: `player-${p++}`,
      kind: 'player',
      at: m.index,
      length: m[0].length,
      value: m[1].replace(';display:none', ''),
    });
  }
  return slots.sort((a, b) => a.at - b.at);
}

/** The page with every container numbered, so the live DOM can be matched back. */
function markContainers(html) {
  let i = 0;
  return html.replace(CONTAINER, (tag) =>
    tag.replace(/>$/, ` data-legacy-slot="${i++}">`)
  );
}

const COLLECT = (wanted) => `(async () => {
  const wanted = ${JSON.stringify(wanted)};
  const read = () => {
    const out = {};
    for (const [id, kind] of Object.entries(wanted)) {
      const el = document.querySelector('[data-legacy-slot="' + id + '"]');
      if (!el) continue;
      if (kind === 'icon') {
        const svgs = el.querySelectorAll('svg');
        if (svgs.length === 1) out[id] = svgs[0].outerHTML;
      } else if (!el.textContent.includes('No definition found')) {
        out[id] = el.firstElementChild.outerHTML;
      }
    }
    return out;
  };
  for (let y = 0; y < document.documentElement.scrollHeight; y += 500) {
    scrollTo(0, y);
    await new Promise((r) => setTimeout(r, 40));
  }
  const present = Object.keys(wanted).filter((id) =>
    document.querySelector('[data-legacy-slot="' + id + '"]')
  ).length;
  const deadline = Date.now() + ${SETTLE_MS};
  let out = read();
  while (Object.keys(out).length < present && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    out = read();
  }
  return JSON.stringify(out);
})()`;

const ASSET_TYPES = {
  mjs: 'text/javascript',
  js: 'text/javascript',
  json: 'application/json',
  css: 'text/css',
  woff2: 'font/woff2',
  woff: 'font/woff',
  ttf: 'font/ttf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  mp4: 'video/mp4',
};

/**
 * A /fr-mirr/ request answered from legacy/assets, the way the Worker answers
 * it from R2, `?range=` slicing included. Null when the file is not on disk.
 */
function mirroredAsset(raw) {
  const url = new URL(raw);
  if (url.origin !== ORIGIN || !url.pathname.startsWith('/fr-mirr/')) return null;
  const file = join(
    ASSETS_DIR,
    decodeURIComponent(url.pathname.slice('/fr-mirr/'.length))
  );
  if (!file.startsWith(ASSETS_DIR + '/') || !existsSync(file)) return null;
  let body = readFileSync(file);
  const range = url.searchParams.get('range');
  if (range) {
    body = Buffer.concat(
      range.split(',').map((pair) => {
        const [from, to] = pair.split('-').map(Number);
        return body.subarray(from, to + 1);
      })
    );
  }
  const ext = file
    .replace(/@[\d.]+$/, '')
    .split('.')
    .pop()
    .toLowerCase();
  return { body, type: ASSET_TYPES[ext] ?? 'application/octet-stream' };
}

/** Hydrates `html` at `route` at one width and returns what filled each slot. */
async function hydrate(cdp, route, html, wanted, width) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', {
    targetId,
    flatten: true,
  });
  const s = (method, params) => cdp.send(method, params, sessionId);
  const url = ORIGIN + encodeURI(route);
  let loaded;
  const onLoad = new Promise((r) => (loaded = r));
  const stop = cdp.listen(async (msg) => {
    if (msg.sessionId !== sessionId) return;
    if (msg.method === 'Page.loadEventFired') loaded();
    if (msg.method !== 'Fetch.requestPaused') return;
    const { requestId, request, resourceType } = msg.params;
    // The document comes from disk, and so does the runtime when the mirror
    // just wrote it to legacy/assets; anything else from the live archive.
    if (resourceType === 'Document' && request.url.split('#')[0] === url) {
      await s('Fetch.fulfillRequest', {
        requestId,
        responseCode: 200,
        responseHeaders: [{ name: 'content-type', value: 'text/html; charset=utf-8' }],
        body: Buffer.from(html).toString('base64'),
      }).catch(() => {});
      return;
    }
    const asset = mirroredAsset(request.url);
    await (
      asset
        ? s('Fetch.fulfillRequest', {
            requestId,
            responseCode: 200,
            responseHeaders: [{ name: 'content-type', value: asset.type }],
            body: asset.body.toString('base64'),
          })
        : s('Fetch.continueRequest', { requestId })
    ).catch(() => {});
  });
  try {
    await s('Page.enable');
    await s('Fetch.enable', { patterns: [{ urlPattern: `${ORIGIN}/*` }] });
    await s('Emulation.setDeviceMetricsOverride', {
      width,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await s('Page.navigate', { url });
    await Promise.race([onLoad, new Promise((r) => setTimeout(r, 30000))]);
    const { result } = await s('Runtime.evaluate', {
      expression: COLLECT(wanted),
      awaitPromise: true,
      returnByValue: true,
    });
    return JSON.parse(result.value);
  } finally {
    stop();
    await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
  }
}

// --- the static page --------------------------------------------------------------

/**
 * Added to every page, after the archive's existing motion rules.
 *
 *  - Text effects split a heading into one span per glyph, each starting at
 *    opacity 0.001, and animate them in.
 *  - The copy-email button is an invisible click target laid over the address;
 *    with nothing left to copy it, it stays invisible and lets clicks through
 *    to the address. The motion rule for bare `opacity:0` made it a 40px
 *    black pill.
 *  - The phone navigation is a 64px bar whose menu the runtime opened on tap.
 *    Its toggle is focusable, so tapping it opens the menu through
 *    :focus-within, with the open variant's own height and crossed icon bars,
 *    and tapping anywhere else closes it.
 */
const PHONE_NAV = 'nav[data-framer-name="Phone"]:focus-within';
const STATIC_CSS =
  '<style data-legacy-static>' +
  '[style*="opacity:0.001"]{opacity:1!important;transform:none!important}' +
  '[aria-label="Copy email button"] [style$="opacity:0"]' +
  '{opacity:0!important;pointer-events:none}' +
  `${PHONE_NAV}{height:min-content!important;max-height:100vh;` +
  'overscroll-behavior:contain;overflow:auto!important}' +
  `${PHONE_NAV} [data-framer-name="Icon"]>*{top:calc(50% - 1px)!important}` +
  `${PHONE_NAV} [data-framer-name="Icon"]>[data-framer-name="Top"]` +
  '{transform:rotate(45deg)!important}' +
  `${PHONE_NAV} [data-framer-name="Icon"]>[data-framer-name="Bottom"]` +
  '{transform:rotate(-45deg)!important}' +
  '</style>';

function audioName(src) {
  return new URL(src).pathname.split('/').pop();
}

/** A card as the runtime rendered it, with its clip served from the archive. */
function localCard(card) {
  return card.replace(
    /<audio controls=""([^>]*)>(\s*)<source src="([^"]+)"/g,
    (_, rest, gap, src) =>
      `<audio controls="" preload="none"${rest}>${gap}<source src="/${AUDIO_DIR}/${audioName(src)}"`
  );
}

/** What goes where a slot was, given what filled it. */
function replacementFor(slot, value) {
  if (slot.kind === 'icon') return `<div style="display:contents">${value}</div>`;
  if (slot.kind === 'definition') return localCard(value);
  return value;
}

/** One page: runtime and forms out, captured fills in. */
function staticPage(html, slots, filled) {
  let out = html;
  for (const slot of [...slots].sort((a, b) => b.at - a.at)) {
    const value = filled[slot.id];
    if (value === undefined) continue;
    out =
      out.slice(0, slot.at) +
      replacementFor(slot, value) +
      out.slice(slot.at + slot.length);
  }
  return out
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, (tag) =>
      /^<script type="application\/ld\+json">/.test(tag) ? tag : ''
    )
    .replace(/<link rel="(?:modulepreload|preconnect)"[^>]*>/g, '')
    .replace(/<form\b[\s\S]*?<\/form>/g, '')
    .replace('</head>', `${STATIC_CSS}</head>`);
}

// --- bake ------------------------------------------------------------------------

const routeOf = (page) => {
  const r = '/' + page.replace(/\.html$/, '');
  return r === '/index' ? '/' : r;
};

/**
 * Bakes every page of legacy/site that still carries the Framer runtime and
 * leaves the rest alone, so running it again changes nothing. Called by
 * scripts/legacy-mirror.mjs right after it writes a fresh mirror.
 *
 * Each page is fingerprinted as it is read, before the bake, and the baseline
 * records that fingerprint together with whatever the bake swapped in.
 */
export async function bakeArchive() {
  const baseline = existsSync(BASELINE) ? readBaseline() : { fills: [], pages: {} };
  const pages = archivePages(SITE_DIR);
  const pending = pages.filter((p) =>
    readFileSync(join(SITE_DIR, p), 'utf8').includes('data-framer-bundle="main"')
  );
  if (pending.length === 0) {
    log(`all ${pages.length} pages are already static`);
    return;
  }

  const cdp = await launchChrome();
  const fills = [];
  const fingerprints = {};
  const audio = new Set();
  let icons = 0;
  let missing = 0;
  try {
    let next = 0;
    await Promise.all(
      Array.from({ length: 4 }, async () => {
        while (next < pending.length) {
          const page = pending[next++];
          const html = readFileSync(join(SITE_DIR, page), 'utf8');
          fingerprints[page] = fingerprint(extractContent(html));
          const slots = slotsOf(html);
          const wanted = Object.fromEntries(
            slots.filter((s) => s.kind !== 'player').map((s) => [s.id, s.kind])
          );
          const filled = Object.fromEntries(
            slots.filter((s) => s.kind === 'player').map((s) => [s.id, s.value])
          );
          for (const width of WIDTHS) {
            const left = Object.fromEntries(
              Object.entries(wanted).filter(([id]) => !(id in filled))
            );
            if (Object.keys(left).length === 0) break;
            Object.assign(
              filled,
              await hydrate(cdp, routeOf(page), markContainers(html), left, width)
            );
          }
          for (const slot of slots) {
            const value = filled[slot.id];
            if (value === undefined) {
              if (slot.kind === 'icon') missing++;
              continue;
            }
            if (slot.kind === 'icon') {
              icons++;
              continue;
            }
            for (const m of value.matchAll(/<source src="([^"]+)"/g)) audio.add(m[1]);
            const prefix = extractContent(html.slice(0, slot.at));
            fills.push({
              page,
              kind: slot.kind,
              index: Object.fromEntries(
                Object.entries(prefix)
                  .filter(([field]) => field !== 'text')
                  .map(([field, list]) => [field, list.length])
              ),
              before: extractContent(html.slice(slot.at, slot.at + slot.length)),
              after: extractContent(replacementFor(slot, value)),
            });
          }
          writeFileSync(join(SITE_DIR, page), staticPage(html, slots, filled));
          log(`${page}: ${Object.keys(filled).length}/${slots.length} slots filled`);
        }
      })
    );
  } finally {
    cdp.close();
  }

  mkdirSync(join(SITE_DIR, AUDIO_DIR), { recursive: true });
  for (const src of audio) {
    const res = await fetch(src);
    if (!res.ok) throw new Error(`fetch ${src}: ${res.status}`);
    writeFileSync(
      join(SITE_DIR, AUDIO_DIR, audioName(src)),
      Buffer.from(await res.arrayBuffer())
    );
  }
  const live = new Set(pages);
  await writeBaseline({
    fills: [
      ...baseline.fills.filter((f) => live.has(f.page) && !(f.page in fingerprints)),
      ...fills,
    ].sort((a, b) => a.page.localeCompare(b.page)),
    pages: Object.fromEntries(
      pages.map((p) => [p, fingerprints[p] ?? baseline.pages[p]]).filter(([, f]) => f)
    ),
  });
  log(
    `${pending.length} pages baked; ${icons} icons, ${missing} icon slots the runtime ` +
      `never filled, ${fills.length} fills (definition cards and players), ${audio.size} clips`
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf('--check');
  if (i !== -1) {
    const rev = process.argv[i + 1];
    checkMode(rev && !rev.startsWith('--') ? rev : 'HEAD');
  } else {
    bakeArchive().catch((err) => {
      console.error(`legacy-static: ${err.message}`);
      process.exit(1);
    });
  }
}
