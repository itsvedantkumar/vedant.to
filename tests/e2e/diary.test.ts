// Browser test of the diary on the production build: `npm run e2e:diary`,
// after `npm run build` (docs/diary.md).
//
// A real redis-server behind the Upstash bridge, `next start`, and Chrome with
// a virtual passkey authenticator (CDP WebAuthn). The page opens with a
// one-time setup code (written straight into Redis, as the CMS would mint
// it), makes the diary's passkey and unlocks with it, which creates the
// diary; V connects an agent, the agent writes through its link over MCP
// (from Node, as an agent would), one entry with a photo it uploaded, and the
// page shows what it wrote, the photo decrypted in the page and opened full
// size. The raw store and the photo bucket (a local S3 fake standing in for
// R2) hold only ciphertext; deleting, turning the agent off, adding a second
// passkey on another authenticator, removing the first, idle-locking (which
// revokes the photo's URL) and a passkey without PRF follow. Every non-local
// request is answered with an empty 204, and any analytics request fails the run.
// A second test lays out the three kinds of entry (text, photo only, text and
// photos) at phone width and checks their geometry in Chrome and, from a static
// copy of the page, in WebKit, the engine of every iPhone browser; without
// WebKit installed (`npx playwright-core install webkit`) that half reports a skip.
// E2E_SCREENSHOTS=<dir> saves a PNG of each screen, light and dark (not
// DIARY_*: tests/setup.mjs clears that prefix).
import { after, afterEach, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import sharp from 'sharp';
import {
  webkit,
  type Browser,
  type BrowserContext,
  type CDPSession,
  type Locator,
  type Page,
} from 'playwright-core';
import {
  dayBounds,
  dayIn,
  formatTime,
  headingDay,
  isoIn,
  wallToMs,
} from '@/lib/diary/day';
import { DIARY_DEV_HOST } from '@/lib/diary/headers.mjs';
import { freePort, launchBrowser, startServer, type Server } from '@/tests/e2e/server';
import {
  redisMissing,
  startLocalUpstash,
  type LocalUpstash,
} from '@/tests/helpers/upstash-bridge';

if (redisMissing)
  throw new Error('npm run e2e:diary needs redis-server (brew install redis)');

const ZONE = 'Asia/Kolkata';
const MARKER = 'zebracorn42';
const FIRST = `first ${MARKER} over breakfast`;
const SECOND = `second ${MARKER} <b>as typed</b>`;
const AGENT = 'e2e agent';
const SHOTS = process.env.E2E_SCREENSHOTS;
const BUCKET = 'diary-e2e-backup';
const PHOTO_W = 1200;
const PHOTO_H = 900;
const TOOLS = [
  'add_entry',
  'read_entries',
  'list_days',
  'search_entries',
  'delete_entry',
];
/** An iPhone 15's screen, in CSS px. */
const PHONE = { width: 393, height: 852 };

let local: LocalUpstash;
let bucket: FakeR2;
let server: Server;
let browser: Browser;
let origin: string;
let anyFailed = false;
const analytics: string[] = [];

type FakeR2 = { url: string; objects: Map<string, Buffer>; stop(): void };

/**
 * The S3 calls the diary makes (PUT, GET, DELETE `/<bucket>/<key>`, path
 * style), in memory, so photos never reach Cloudflare. Signatures are not checked.
 */
async function startFakeR2(): Promise<FakeR2> {
  const objects = new Map<string, Buffer>();
  const fake = createServer(async (req, res) => {
    const key = decodeURIComponent(
      new URL(req.url ?? '/', 'http://r2').pathname.slice(1)
    );
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const stored = objects.get(key);
    if (req.method === 'PUT') {
      objects.set(key, Buffer.concat(chunks));
      res.writeHead(200, { ETag: '"e2e"' }).end();
    } else if (req.method === 'DELETE') {
      objects.delete(key);
      res.writeHead(204).end();
    } else if (req.method === 'GET' && stored) {
      res
        .writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': stored.length,
        })
        .end(stored);
    } else {
      res
        .writeHead(404, { 'Content-Type': 'application/xml' })
        .end(
          '<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code></Error>'
        );
    }
  });
  const port = await freePort();
  const { promise, resolve } = Promise.withResolvers<void>();
  fake.listen(port, '127.0.0.1', resolve);
  await promise;
  return {
    url: `http://127.0.0.1:${port}`,
    objects,
    stop: () => {
      fake.closeAllConnections();
      fake.close();
    },
  };
}

/** A photo as a phone would send it: a JPEG whose EXIF carries the marker. */
function makePhoto(): Promise<Buffer> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${PHOTO_W}" height="${PHOTO_H}">
    <defs><linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#f4c58f"/><stop offset="1" stop-color="#5b7fb0"/>
    </linearGradient></defs>
    <rect width="100%" height="100%" fill="url(#sky)"/>
    <circle cx="840" cy="330" r="110" fill="#fff4dc"/>
    <path d="M0 720 L300 520 L520 680 L800 470 L1200 740 L1200 900 L0 900 Z" fill="#2f3b52"/>
  </svg>`;
  return sharp(Buffer.from(svg))
    .jpeg({ quality: 85 })
    .withExif({ IFD0: { ImageDescription: MARKER } })
    .toBuffer();
}

before(async () => {
  local = await startLocalUpstash();
  bucket = await startFakeR2();
  const port = await freePort();
  server = await startServer(port, {
    UPSTASH_REDIS_REST_URL: local.url,
    UPSTASH_REDIS_REST_TOKEN: 'local-test',
    VERCEL_ENV: undefined,
    VERCEL_URL: undefined,
    R2_ACCOUNT_ID: 'e2e',
    R2_ACCESS_KEY_ID: 'e2e',
    R2_SECRET_ACCESS_KEY: 'e2e',
    R2_BACKUP_BUCKET_NAME: BUCKET,
    R2_ENDPOINT: bucket.url,
  });
  origin = `http://${DIARY_DEV_HOST}:${port}`;
  browser = await launchBrowser();
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
});

afterEach((t) => {
  // TestContext.passed exists at runtime (Node 24) but not in @types/node yet.
  if ('passed' in t && t.passed === false) anyFailed = true;
});

after(async () => {
  try {
    await browser?.close();
  } finally {
    server?.stop();
    bucket?.stop();
    await local?.stop();
    if (anyFailed && server?.stderr())
      console.error(`next start stderr:\n${server.stderr()}`);
  }
  assert.deepEqual(analytics, [], 'analytics requested on the diary host');
});

type Opened = {
  context: BrowserContext;
  page: Page;
  errors: string[];
  cdp: CDPSession;
  authenticator: string;
  code: string;
};

/** A virtual platform authenticator on the page, with or without PRF. */
async function addAuthenticator(cdp: CDPSession, hasPrf: boolean): Promise<string> {
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      ctap2Version: 'ctap2_1',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
      hasPrf,
    },
  });
  return authenticatorId;
}

/**
 * A fresh context on an empty diary in Kolkata, with its own virtual
 * authenticator, opened with a one-time setup code the way the CMS hands it
 * over: only the code's SHA-256 in Redis, the code in the URL fragment.
 */
async function openDiary(hasPrf: boolean): Promise<Opened> {
  await local.raw.send(['FLUSHALL']);
  const context = await browser.newContext({
    timezoneId: ZONE,
    viewport: { width: 1280, height: 800 },
  });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  // The page's clock starts at the real time, because entries carry the
  // server's real time; it still flows, and the idle test jumps it forward.
  await context.clock.install({ time: new Date() });
  await context.clock.resume();
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (/\/ingest\/|posthog/.test(url.href)) analytics.push(url.href);
    return url.origin === origin ? route.continue() : route.fulfill({ status: 204 });
  });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  page.on('response', (res) => {
    const { pathname } = new URL(res.url());
    if (res.status() >= 400)
      errors.push(`${res.status()} ${res.request().method()} ${pathname}`);
  });

  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const authenticator = await addAuthenticator(cdp, hasPrf);

  const code = randomBytes(32).toString('base64url');
  const hash = createHash('sha256').update(code).digest('base64url');
  await local.raw.send([
    'SET',
    `diary:setup:${hash}`,
    JSON.stringify({ exp: Date.now() + 600_000 }),
    'EX',
    '600',
  ]);
  await page.goto(`${origin}/#setup=${code}`);
  return { context, page, errors, cdp, authenticator, code };
}

/** The screen as it is, light and dark. */
async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    // transition-colors would otherwise be caught halfway from the last scheme.
    await page.screenshot({
      path: join(SHOTS, `${name}-${colorScheme}.png`),
      fullPage: true,
      animations: 'disabled',
    });
  }
  await page.emulateMedia({ colorScheme: 'light' });
}

/** Waits for a photo the page decrypted and drew: its natural size and URL. */
async function drawn(
  img: Locator
): Promise<{ width: number; height: number; src: string }> {
  await img.waitFor();
  return img.evaluate(async (el) => {
    if (!(el instanceof HTMLImageElement)) throw new Error('not an image');
    await el.decode();
    return { width: el.naturalWidth, height: el.naturalHeight, src: el.src };
  });
}

/**
 * Whether a blob: URL still loads in the page, as an image: the CSP allows
 * blob: for img-src only, so fetch() would fail either way.
 */
function stillOpens(page: Page, src: string): Promise<boolean> {
  return page.evaluate((url) => {
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const img = new Image();
    img.onload = () => resolve(true);
    img.onerror = () => resolve(false);
    img.src = url;
    return promise;
  }, src);
}

async function sessionCookie(context: BrowserContext): Promise<string | undefined> {
  return (await context.cookies(origin)).find((c) => c.name === 'diary_session')?.value;
}

/** An entry's time: the button that opens its options. */
const options = (row: Locator) => row.getByRole('button', { name: /, entry options$/ });
const expanded = async (row: Locator) =>
  (await options(row).getAttribute('aria-expanded')) === 'true';

/** Why the WebKit half of the layout test cannot run here, or false. */
const WEBKIT_MISSING =
  !existsSync(webkit.executablePath()) &&
  'WebKit is not installed (npx playwright-core install webkit): the iPhone layout check did not run';

type Span = { top: number; bottom: number };
type TimelineLayout = {
  entries: { time: Span; content: Span }[];
  headingPx: number;
  textPx: number;
  scrollWidth: number;
  width: number;
};

/**
 * Runs in the page (Chrome live, or WebKit on the static copy): where each
 * entry's time and its content (text from `texts`, photos) sit, and the font
 * sizes of the day heading and the entry text.
 */
function measureTimeline(texts: string[]): TimelineLayout {
  const span = (els: Element[]) => {
    const rects = els.map((el) => el.getBoundingClientRect());
    return {
      top: Math.min(...rects.map((r) => r.top)),
      bottom: Math.max(...rects.map((r) => r.bottom)),
    };
  };
  const isText = (el: Element) => texts.includes(el.textContent ?? '');
  const rows = [...document.querySelectorAll('main section ol > li')];
  const heading = rows[0]?.closest('section')?.querySelector('h2');
  const text = [...document.querySelectorAll('main section li p')].find(isText);
  if (!heading || !text) throw new Error('no timeline on the page');
  return {
    entries: rows.map((li, i) => {
      const time = li.querySelector('time');
      const content = [
        ...li.querySelectorAll('p, [role="group"][aria-label^="photos"]'),
      ].filter((el) => el.getAttribute('role') === 'group' || isText(el));
      if (!time || content.length === 0)
        throw new Error(`entry ${i + 1} has no time or no content`);
      return { time: span([time]), content: span(content) };
    }),
    headingPx: parseFloat(getComputedStyle(heading).fontSize),
    textPx: parseFloat(getComputedStyle(text).fontSize),
    scrollWidth: document.documentElement.scrollWidth,
    width: window.innerWidth,
  };
}

/** What is wrong with a timeline's layout; empty when nothing is. */
function layoutProblems(layout: TimelineLayout): string[] {
  const { entries, headingPx, textPx, scrollWidth, width } = layout;
  const px = (n: number) => n.toFixed(1);
  const problems: string[] = [];
  entries.forEach(({ time, content }, i) => {
    if (time.bottom > content.top)
      problems.push(
        `entry ${i + 1}: its time (bottom ${px(time.bottom)}) is not above its content (top ${px(content.top)})`
      );
  });
  const gaps = entries.slice(1).map((e, i) => e.time.top - entries[i].content.bottom);
  if (Math.max(...gaps) - Math.min(...gaps) > 1)
    problems.push(`uneven gaps between entries: ${gaps.map(px).join(', ')} px`);
  if (scrollWidth > width)
    problems.push(`scrolls sideways: ${scrollWidth} px of content in ${width}`);
  if (headingPx <= textPx)
    problems.push(
      `day heading ${headingPx} px is not bigger than entry text ${textPx} px`
    );
  return problems;
}

/**
 * The page as static HTML: its DOM with every stylesheet's rules inlined (URLs
 * made absolute), no scripts, and each decrypted photo, a blob: URL that dies
 * with this page, swapped for a small 4:3 image.
 */
function staticCopy(page: Page): Promise<string> {
  return page.evaluate(() => {
    const css = [...document.styleSheets]
      .map((sheet) =>
        [...sheet.cssRules]
          .map((rule) =>
            rule.cssText.replace(
              /url\("([^"]+)"\)/g,
              (_, url: string) =>
                `url("${new URL(url, sheet.href ?? location.href).href}")`
            )
          )
          .join('\n')
      )
      .join('\n');
    const canvas = document.createElement('canvas');
    canvas.width = 8;
    canvas.height = 6;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('no 2d canvas');
    ctx.fillStyle = '#5b7fb0';
    ctx.fillRect(0, 0, 8, 6);
    const photo = canvas.toDataURL('image/png');
    const copy = document.documentElement.cloneNode(true) as HTMLElement;
    for (const el of copy.querySelectorAll('script, style, link, meta[http-equiv]'))
      el.remove();
    for (const img of copy.querySelectorAll('img'))
      if (img.getAttribute('src')?.startsWith('blob:')) img.setAttribute('src', photo);
    const style = document.createElement('style');
    style.textContent = css;
    copy.querySelector('head')?.append(style);
    return `<!doctype html>\n${copy.outerHTML}`;
  });
}

/** The static copy in WebKit at phone size: its layout problems; screenshots too. */
async function webkitProblems(html: string, texts: string[]): Promise<string[]> {
  const engine = await webkit.launch();
  try {
    const context = await engine.newContext({
      viewport: PHONE,
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
    });
    const copyUrl = `${origin}/e2e-timeline-copy`;
    await context.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.href === copyUrl)
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html });
      if (url.origin !== origin) return route.fulfill({ status: 204 });
      // Fonts, from the server the page came from.
      const res = await fetch(new URL(url.pathname + url.search, server.base));
      return route.fulfill({
        status: res.status,
        contentType: res.headers.get('content-type') ?? undefined,
        body: Buffer.from(await res.arrayBuffer()),
      });
    });
    const page = await context.newPage();
    await page.goto(copyUrl);
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const problems = layoutProblems(await page.evaluate(measureTimeline, texts));
    if (SHOTS)
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme });
        await page.screenshot({
          path: join(SHOTS, `9-webkit-timeline-${colorScheme}.png`),
          fullPage: true,
          animations: 'disabled',
        });
      }
    return problems;
  } finally {
    await engine.close();
  }
}

/** From the empty diary: connects an agent named AGENT and returns its link. */
async function connectAgent(page: Page): Promise<string> {
  await page.getByRole('button', { name: /connect an agent/ }).click();
  await page.getByLabel('name', { exact: true }).fill(AGENT);
  await page.getByRole('button', { name: 'create link' }).click();
  const line = await page.locator('[data-agent-link]').innerText();
  const link = /: (\S+) — /.exec(line)?.[1];
  assert.ok(link, `no link in: ${line}`);
  return link;
}

const unlockButton = (page: Page) =>
  page.getByRole('button', { name: 'unlock the diary with your passkey' });
const createButton = (page: Page) =>
  page.getByRole('button', { name: 'create your diary passkey' });

/**
 * Clicks `button` (unlock, by default) and waits for the open diary; a notice
 * instead fails with its words, and a hang with the page's errors.
 */
async function unlock(
  page: Page,
  errors: string[],
  button = unlockButton(page)
): Promise<void> {
  await button.click();
  const opened = page.getByRole('button', { name: 'lock', exact: true });
  // The idle notice is what the page said before this unlock, and "passkey
  // saved" is progress, not its answer.
  const notice = page
    .locator('main > p[role]')
    .filter({ hasNotText: /locked after 15 minutes|passkey saved/ });
  try {
    await opened.or(notice).first().waitFor({ timeout: 15_000 });
  } catch (err) {
    throw new Error(`unlock hung; page errors: ${JSON.stringify(errors)}`, {
      cause: err,
    });
  }
  if (!(await opened.isVisible()))
    assert.fail(`unlock failed: ${await notice.innerText()}`);
}

/** Every value under diary:*, as the server stores it. */
async function rawDiaryValues(): Promise<string[]> {
  const keys = (await local.raw.send(['KEYS', 'diary:*'])) as string[];
  const values: string[] = [];
  for (const key of keys) {
    const type = await local.raw.send(['TYPE', key]);
    const reply =
      type === 'hash'
        ? await local.raw.send(['HGETALL', key])
        : type === 'zset'
          ? await local.raw.send(['ZRANGE', key, '0', '-1', 'WITHSCORES'])
          : await local.raw.send(['GET', key]);
    values.push(JSON.stringify(reply));
  }
  return values;
}

type RpcReply = { jsonrpc: string; id?: number; result?: unknown; error?: unknown };
type ToolResult = { content?: { type: string; text?: string }[]; isError?: boolean };

/** An MCP client over the agent link, as an agent runs one: JSON only. */
function mcpClient(link: string) {
  let id = 0;
  let protocol: string | undefined;
  const post = (message: object) =>
    fetch(link, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(protocol ? { 'MCP-Protocol-Version': protocol } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', ...message }),
    });

  async function call(method: string, params: Record<string, unknown> = {}) {
    const res = await post({ id: ++id, method, params });
    assert.equal(res.status, 200, `${method} answered ${res.status}`);
    assert.match(res.headers.get('content-type') ?? '', /^application\/json/);
    const reply: RpcReply = await res.json();
    assert.equal(reply.id, id);
    assert.equal(reply.error, undefined, `${method}: ${JSON.stringify(reply.error)}`);
    return reply.result;
  }

  return {
    post,
    async initialize() {
      const result = await call('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'diary e2e', version: '1.0.0' },
      });
      assert.ok(result && typeof result === 'object' && 'protocolVersion' in result);
      protocol = String(result.protocolVersion);
      const ack = await post({ method: 'notifications/initialized' });
      assert.equal(ack.status, 202, 'notifications/initialized');
    },
    async tools(): Promise<string[]> {
      const result = await call('tools/list');
      assert.ok(result && typeof result === 'object' && 'tools' in result);
      const tools = result.tools as { name: string }[];
      return tools.map((t) => t.name);
    },
    async tool(name: string, args: Record<string, unknown>): Promise<string> {
      const result = (await call('tools/call', { name, arguments: args })) as ToolResult;
      const text = JSON.stringify(result);
      assert.notEqual(result.isError, true, `${name} failed: ${text}`);
      return text;
    },
  };
}

test('an agent writes through its link; the page reads it and the server holds only ciphertext', async () => {
  const { context, page, errors, cdp, authenticator, code } = await openDiary(true);
  const verifyBodies: string[] = [];
  const enrollBodies: string[] = [];
  const agentBodies: string[] = [];
  page.on('request', (r) => {
    if (r.url().endsWith('/api/diary/unlock/verify'))
      verifyBodies.push(r.postData() ?? '');
    if (r.url().endsWith('/api/diary/enroll/verify'))
      enrollBodies.push(r.postData() ?? '');
    if (r.url().endsWith('/api/diary/agents') && r.method() === 'POST')
      agentBodies.push(r.postData() ?? '');
  });

  // The setup code leaves the address bar at once.
  await createButton(page).waitFor();
  await page.waitForURL((url) => url.hash === '', { timeout: 5_000 });
  assert.ok(!page.url().includes(code), 'the setup code stayed in the URL');
  await shot(page, '1-setup');
  // Make the diary's passkey, then unlock with it: that first unlock creates the diary.
  await unlock(page, errors, createButton(page));
  assert.equal(enrollBodies.length, 1);
  assert.match(enrollBodies[0], /"clientExtensionResults":\{"prf":\{"enabled":true\}\}/);
  assert.equal(await local.raw.send(['HLEN', 'diary:creds']), 1);
  assert.deepEqual(
    await local.raw.send(['KEYS', 'diary:setup:*']),
    [],
    'code not used up'
  );
  assert.ok(await local.raw.send(['GET', 'diary:recovery']), 'no recovery record');
  assert.match(
    String(await local.raw.send(['GET', 'diary:manage'])),
    /^[A-Za-z0-9_-]{43}$/,
    'no manage proof hash'
  );
  assert.equal(await page.getByRole('heading', { level: 1 }).innerText(), 'diary');
  await page.getByRole('heading', { name: 'nothing written yet' }).waitFor();
  await shot(page, '2-empty');

  // Connect an agent from the empty diary.
  await page.getByRole('button', { name: /connect an agent/ }).click();
  const name = page.getByLabel('name', { exact: true });
  assert.equal(await name.inputValue(), 'instinct');
  assert.ok(
    await name.evaluate((el) => el === document.activeElement),
    'name not focused'
  );
  await name.fill(AGENT);
  await page.getByRole('button', { name: 'create link' }).click();
  const linkText = page.locator('[data-agent-link]');
  await linkText.waitFor();
  const line = await linkText.innerText();
  const found =
    /^Diary \(private, read & write\): (\S+) — it's an MCP server \(streamable HTTP, no login\)\. .*never share this link\.$/.exec(
      line
    );
  assert.ok(found, `unexpected agent message: ${line}`);
  const link = found[1];
  const token = new RegExp(
    `^${origin}/api/diary/mcp/([A-Za-z0-9_-]{16})\\.([A-Za-z0-9_-]{43})$`
  ).exec(link);
  assert.ok(token, `unexpected link: ${link}`);
  const secret = token[2];
  await page.getByText("it won't be shown again.", { exact: false }).waitFor();
  await page.getByRole('button', { name: 'copy', exact: true }).click();
  await page.getByRole('button', { name: 'copied', exact: true }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), line);
  await page.getByText(AGENT, { exact: true }).waitFor();
  // An unused link expires 90 days after it was made; no `keep` until it is close.
  const agentRow = page.getByRole('listitem').filter({ hasText: AGENT });
  const due = new Date(Date.now() + 90 * 86_400_000)
    .toLocaleDateString('en-US', { timeZone: ZONE, month: 'short', day: 'numeric' })
    .toLowerCase();
  assert.match(await agentRow.innerText(), new RegExp(`· expires ${due}\\b`));
  assert.equal(await page.getByRole('button', { name: `keep ${AGENT}` }).count(), 0);
  await shot(page, '3-link-shown');

  // The server got the hash and the wrap, never the secret.
  assert.equal(agentBodies.length, 1);
  assert.ok(!agentBodies[0].includes(secret), 'the agent secret left the page');

  // The agent, from Node: what an MCP client sends.
  const agent = mcpClient(link);
  await agent.initialize();
  assert.deepEqual((await agent.tools()).toSorted(), TOOLS.toSorted());
  const now = Date.now();
  const today = dayIn(now, ZONE);
  const [start] = dayBounds(today, ZONE);
  const earlier = start + Math.floor((now - start) / 2);
  await agent.tool('add_entry', { text: FIRST, at: isoIn(earlier, ZONE).slice(0, 19) });
  // A photo, uploaded through the link, then attached to the second entry.
  const jpeg = await makePhoto();
  const upload = await fetch(`${link}/photos`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/jpeg' },
    body: new Uint8Array(jpeg),
  });
  assert.equal(upload.status, 201);
  const uploaded: { photo: string; expires_in: number } = await upload.json();
  assert.match(uploaded.photo, /^[A-Za-z0-9_-]{16}$/);
  assert.equal(uploaded.expires_in, 3600);
  const object = bucket.objects.get(`${BUCKET}/diary/photos/${uploaded.photo}`);
  assert.ok(object, 'the photo was not stored');
  assert.ok(!object.includes(MARKER), 'the bucket holds the photo in the clear');
  const beforeSecond = Date.now();
  await agent.tool('add_entry', { text: SECOND, photos: [{ upload: uploaded.photo }] });
  const afterSecond = Date.now();

  // Back to the diary: it loads afresh and shows both, oldest first.
  const photoFetched = page.waitForResponse((r) =>
    r.url().includes('/api/diary/photos/')
  );
  await page.getByRole('button', { name: 'diary', exact: true }).click();
  const day = page.getByRole('region', { name: headingDay(today, today), exact: true });
  await day.waitFor();
  const rows = day.getByRole('listitem');
  await rows.nth(1).waitFor();
  assert.equal(await rows.count(), 2);
  assert.equal(await rows.nth(0).locator('time').innerText(), formatTime(earlier, ZONE));
  assert.ok(
    [formatTime(beforeSecond, ZONE), formatTime(afterSecond, ZONE)].includes(
      await rows.nth(1).locator('time').innerText()
    )
  );
  // Each entry is its time and what was written: no agent name, no delete until asked.
  await rows.nth(0).getByText(FIRST, { exact: true }).waitFor();
  for (const row of [rows.nth(0), rows.nth(1)])
    assert.doesNotMatch(await row.innerText(), new RegExp(`via|${AGENT}|delete`));
  assert.equal(await day.getByRole('button', { name: /delete/ }).count(), 0);
  // Plain text: the agent's markup shows as typed and renders nothing.
  await rows.nth(1).getByText(SECOND, { exact: true }).waitFor();
  assert.equal(await rows.nth(1).locator('b').count(), 0);

  // The photo: ciphertext from the server, decrypted and drawn in the page.
  const fetched = await photoFetched;
  assert.equal(new URL(fetched.url()).pathname, `/api/diary/photos/${uploaded.photo}`);
  assert.match(fetched.headers()['cache-control'] ?? '', /no-store/);
  assert.equal(fetched.headers()['content-type'], 'application/octet-stream');
  assert.deepEqual(await fetched.body(), object);
  const thumb = day.getByRole('button', { name: /^open photo 1 of 1, / });
  const shown = await drawn(thumb.locator('img'));
  // Under the second entry, not the first.
  assert.equal(
    await rows
      .nth(1)
      .getByRole('button', { name: /^open photo/ })
      .count(),
    1
  );
  assert.deepEqual([shown.width, shown.height], [PHOTO_W, PHOTO_H]);
  assert.match(shown.src, /^blob:/);
  assert.equal(await stillOpens(page, shown.src), true);
  await shot(page, '4-timeline');

  // Full size in an overlay; Escape closes it and focus returns to the thumbnail.
  await thumb.click();
  const overlay = page.getByRole('dialog', { name: /^photo 1 of 1, / });
  const full = await drawn(overlay.getByRole('img'));
  assert.equal(full.width, PHOTO_W);
  assert.ok(
    await overlay
      .getByRole('button', { name: 'close' })
      .evaluate((el) => el === document.activeElement),
    'close not focused'
  );
  await shot(page, '4b-photo-open');
  await page.keyboard.press('Escape');
  await overlay.waitFor({ state: 'detached' });
  assert.ok(
    await thumb.evaluate((el) => el === document.activeElement),
    'focus did not return to the thumbnail'
  );
  await thumb.click();
  await overlay.getByRole('button', { name: 'close' }).click();
  await overlay.waitFor({ state: 'detached' });
  assert.equal(await expanded(rows.nth(1)), false, 'opening a photo opened the options');

  for (const value of await rawDiaryValues()) {
    assert.ok(!value.includes(MARKER), value);
    assert.ok(!value.includes('breakfast'), value);
    assert.ok(!value.includes(secret), value);
  }

  // An entry's options open from its time, or a tap on its text; a drag that
  // selects the text opens nothing, and only one entry is open at a time.
  const firstText = await rows.nth(0).getByText(FIRST, { exact: true }).boundingBox();
  assert.ok(firstText);
  const middle = firstText.y + firstText.height / 2;
  await page.mouse.move(firstText.x + 2, middle);
  await page.mouse.down();
  await page.mouse.move(firstText.x + firstText.width - 2, middle, { steps: 5 });
  await page.mouse.up();
  assert.ok(
    await page.evaluate(() => !document.getSelection()?.isCollapsed),
    'the drag selected nothing'
  );
  assert.equal(await expanded(rows.nth(0)), false, 'selecting text opened the options');
  await rows.nth(1).getByText(SECOND, { exact: true }).click();
  assert.equal(await expanded(rows.nth(1)), true, 'a tap on the text opened nothing');
  await rows
    .nth(1)
    .getByRole('button', { name: /^delete the / })
    .waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await expanded(rows.nth(1)), false, 'Escape left the options open');
  await rows.nth(1).getByText(SECOND, { exact: true }).click();
  await options(rows.nth(0)).click();
  assert.equal(await expanded(rows.nth(0)), true);
  assert.equal(await expanded(rows.nth(1)), false, 'two entries open at once');
  assert.equal(
    await rows
      .nth(1)
      .getByRole('button', { name: /^delete the / })
      .count(),
    0
  );
  await shot(page, '4c-entry-options');
  // From the options, Escape closes them and puts focus back on the time.
  await page.keyboard.press('Tab');
  const askDelete = rows.nth(0).getByRole('button', { name: /^delete the / });
  assert.ok(await askDelete.evaluate((el) => el === document.activeElement));
  await page.keyboard.press('Escape');
  await askDelete.waitFor({ state: 'detached' });
  assert.ok(
    await options(rows.nth(0)).evaluate((el) => el === document.activeElement),
    'focus did not return to the time'
  );

  // Delete the first entry: two steps from its options, no dialog.
  page.on('dialog', (d) => assert.fail(`unexpected dialog: ${d.message()}`));
  await options(rows.nth(0)).click();
  await askDelete.click();
  const deleted = page.waitForResponse(
    (r) => r.request().method() === 'DELETE' && /\/api\/diary\/entries\//.test(r.url())
  );
  await rows.nth(0).getByRole('button', { name: 'yes, delete' }).click();
  const deletion = await deleted;
  assert.equal(deletion.status(), 200);
  assert.match(
    deletion.request().headers()['x-diary-proof'] ?? '',
    /^[A-Za-z0-9_-]{43}$/
  );
  // The session cookie alone, without the proof only the page can make, deletes nothing.
  const cookieOnly = await context.request.delete(
    `${origin}/api/diary/entries/${'A'.repeat(16)}`,
    { headers: { origin } }
  );
  assert.equal(cookieOnly.status(), 401);
  assert.deepEqual(await cookieOnly.json(), { error: 'proof required' });
  await day.getByText(FIRST).waitFor({ state: 'detached' });
  assert.equal(await rows.count(), 1);

  const read = await agent.tool('read_entries', {});
  assert.ok(read.includes(`second ${MARKER}`), read);
  assert.ok(!read.includes(`first ${MARKER}`), read);
  // The agent learns there is a photo, never what is in it.
  assert.match(read, /\(1 photo\)/);
  assert.ok(!read.includes('"type":"image"'), read);

  // Turning the agent off kills its link at once.
  await page.getByRole('button', { name: 'agents', exact: true }).click();
  await page.getByRole('button', { name: `turn off ${AGENT}` }).click();
  await page.getByRole('button', { name: 'yes, turn off' }).click();
  await page.getByText('no agents yet.', { exact: false }).waitFor();
  const gone = await agent.post({ id: 99, method: 'tools/list', params: {} });
  assert.equal(gone.status, 404);
  assert.equal((await fetch(link)).status, 404);

  // A second passkey, as from another device: the first authenticator goes,
  // a new one makes the passkey, and the page links it with that one alone.
  await cdp.send('WebAuthn.removeVirtualAuthenticator', {
    authenticatorId: authenticator,
  });
  await addAuthenticator(cdp, true);
  const passkeys = page.getByRole('region', { name: 'passkeys' });
  await passkeys.getByRole('listitem').first().waitFor();
  assert.equal(await passkeys.getByRole('listitem').count(), 1);
  await page.getByRole('button', { name: 'add another passkey' }).click();
  await page
    .getByText('added. that passkey opens the diary now.')
    .waitFor({ timeout: 15_000 });
  await passkeys.getByRole('listitem').nth(1).waitFor();
  assert.equal(await passkeys.getByText('not linked').count(), 0);
  assert.equal(await local.raw.send(['HLEN', 'diary:creds']), 2);
  assert.equal(await local.raw.send(['HLEN', 'diary:keys']), 2);
  await shot(page, '6-passkeys');

  // The first one, whose device is gone, can be removed; the one in use can't be.
  const removeButtons = passkeys.getByRole('button', { name: /^remove / });
  assert.equal(await removeButtons.count(), 1);
  await removeButtons.click();
  await passkeys.getByRole('button', { name: 'yes, remove' }).click();
  await passkeys.getByRole('listitem').nth(1).waitFor({ state: 'detached' });
  assert.equal(await local.raw.send(['HLEN', 'diary:creds']), 1);
  assert.equal(await local.raw.send(['HLEN', 'diary:keys']), 1);
  await page.getByRole('button', { name: 'diary', exact: true }).click();
  await day.waitFor();

  // Fifteen idle minutes lock it, and the session ends with it.
  assert.ok(await sessionCookie(context), 'no session while open');
  const lockedSrc = (await drawn(thumb.locator('img'))).src;
  const locked = page.waitForResponse((r) => r.url().endsWith('/api/diary/lock'));
  await page.clock.fastForward('15:30');
  await page.getByText('locked after 15 minutes without activity.').waitFor();
  await locked;
  assert.equal(await sessionCookie(context), undefined);
  assert.equal(await day.count(), 0);
  // The decrypted photo went with the timeline: its blob: URL no longer opens.
  const seen = errors.length;
  assert.equal(
    await stillOpens(page, lockedSrc),
    false,
    'the photo URL outlived the lock'
  );
  const refused = errors.splice(seen);
  assert.ok(
    refused.every((e) => /ERR_FILE_NOT_FOUND/.test(e)),
    JSON.stringify(refused)
  );
  await shot(page, '5-idle-locked');

  await page.setViewportSize({ width: 375, height: 812 });
  await unlock(page, errors);
  await day.getByText(SECOND, { exact: true }).waitFor();
  assert.equal((await drawn(thumb.locator('img'))).width, PHOTO_W);
  assert.ok(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    'the page scrolls sideways at 375 px'
  );
  await shot(page, '7-timeline-375');

  for (const body of verifyBodies) {
    const sent = JSON.parse(body) as { clientExtensionResults: object };
    assert.deepEqual(sent.clientExtensionResults, {}, 'the PRF output left the page');
    assert.ok(!body.includes('"prf"'));
  }
  assert.deepEqual(errors, []);

  // Its passkey removed from another device while this one sat in the
  // background: coming back to the page locks it.
  await local.raw.send(['DEL', 'diary:cred-cids']);
  const rechecked = page.waitForResponse((r) => r.url().endsWith('/api/diary/passkeys'));
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  assert.equal((await rechecked).status(), 401);
  await page.getByText('your session ended. unlock again.').waitFor();
  assert.equal(await page.getByRole('button', { name: 'lock', exact: true }).count(), 0);
  assert.equal(await day.count(), 0);
  const unexpected = errors.filter(
    (e) =>
      e !== '401 GET /api/diary/passkeys' &&
      !/Failed to load resource: the server responded with a status of 401/.test(e)
  );
  assert.deepEqual(unexpected, []);
  await context.close();
});

test('text, photo-only and text-with-photos entries lay out evenly at phone width, in Chrome and WebKit', async (t) => {
  const { context, page, errors } = await openDiary(true);
  await unlock(page, errors, createButton(page));
  const link = await connectAgent(page);
  const agent = mcpClient(link);
  await agent.initialize();
  const today = dayIn(Date.now(), ZONE);
  // Yesterday: four entries that can't straddle midnight however late it runs.
  const yesterday = dayIn(dayBounds(today, ZONE)[0] - 1, ZONE);
  const at = (time: string) => `${yesterday}T${time}`;
  const jpeg = await makePhoto();
  const upload = async () => {
    const res = await fetch(`${link}/photos`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/jpeg' },
      body: new Uint8Array(jpeg),
    });
    assert.equal(res.status, 201);
    const uploaded: { photo: string } = await res.json();
    return { upload: uploaded.photo };
  };
  const texts = [
    'slept in, then went across town for the appointment.\n\nneed to start on the deck tomorrow morning',
    'dinner with the team, two photos from the table',
    'long walk after dinner. the street was empty and it was nice',
  ];
  await agent.tool('add_entry', { text: texts[0], at: at('20:36') });
  await agent.tool('add_entry', { photos: [await upload()], at: at('20:43') });
  await agent.tool('add_entry', {
    text: texts[1],
    photos: [await upload(), await upload()],
    at: at('21:12'),
  });
  await agent.tool('add_entry', { text: texts[2], at: at('22:05') });

  await page.setViewportSize(PHONE);
  await page.getByRole('button', { name: 'diary', exact: true }).click();
  const photos = page.locator('main section li img');
  await photos.nth(2).waitFor();
  for (const img of await photos.all()) await drawn(img);
  assert.equal(await page.locator('main section ol > li').count(), 4);

  await t.test('in Chrome', async () => {
    assert.deepEqual(layoutProblems(await page.evaluate(measureTimeline, texts)), []);
    await shot(page, '9-chrome-timeline');
  });
  const html = await staticCopy(page);
  await t.test('in WebKit, from a static copy', { skip: WEBKIT_MISSING }, async () => {
    assert.deepEqual(await webkitProblems(html, texts), []);
  });

  // The day is named by its date alone; this year's go without the year.
  const day = page.getByRole('region', {
    name: headingDay(yesterday, today),
    exact: true,
  });
  assert.equal(await day.getByRole('listitem').count(), 4);
  assert.deepEqual(errors, []);
  await context.close();
});

test('a passkey without PRF is refused before it is saved, and says what to do', async () => {
  const { context, page, errors, code } = await openDiary(false);
  await createButton(page).click();
  await page
    .getByText(/can.t make the key that encrypts your diary, so it wasn.t saved/)
    .waitFor();
  assert.equal(await page.getByRole('button', { name: 'lock', exact: true }).count(), 0);
  assert.equal(await local.raw.send(['HLEN', 'diary:creds']), 0);
  assert.equal(await sessionCookie(context), undefined);
  // The code still works: the owner can try again with a passkey that has PRF.
  const hash = createHash('sha256').update(code).digest('base64url');
  assert.equal(await local.raw.send(['EXISTS', `diary:setup:${hash}`]), 1);
  await createButton(page).waitFor();
  await shot(page, '8-no-prf');
  // The refusal is the one expected failure: 400 from the verify step.
  const unexpected = errors.filter(
    (e) =>
      e !== '400 POST /api/diary/enroll/verify' &&
      !/Failed to load resource: the server responded with a status of 400/.test(e)
  );
  assert.deepEqual(unexpected, []);
  assert.ok(errors.includes('400 POST /api/diary/enroll/verify'));
  await context.close();
});
