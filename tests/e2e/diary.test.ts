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
// The audio tests drive the real page in Chrome and in WebKit (WebKit's passkey
// is a stand-in backed by tests/helpers/webauthn-authenticator.ts, since it
// has no virtual authenticator): an agent uploads synthetic tones of every
// accepted type (Opus packets from Chrome's WebCodecs muxed into Ogg, files
// from Chrome's MediaRecorder and macOS's afconvert, WAV and MP3 built in
// Node), each plays to its end, muted, and the lock, the idle lock and a delete
// leave nothing playable behind. One more run makes the bucket refuse a write.
// The nightly backup and second copy then run as the ops Worker calls them,
// into a mirror bucket on the same S3 fake.
// E2E_SCREENSHOTS=<dir> saves a PNG of each screen, light and dark (not
// DIARY_*: tests/setup.mjs clears that prefix).
import { after, afterEach, before, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import sharp from 'sharp';
import {
  webkit,
  type Browser,
  type BrowserContext,
  type CDPSession,
  type Locator,
  type ElementHandle,
  type Page,
  type Request as PageRequest,
  type Route,
} from 'playwright-core';
import { clock } from '@/components/diary/clock';
import { NOT_AUDIO, sniffAudio } from '@/lib/diary/audio';
import {
  dayBounds,
  dayIn,
  formatTime,
  headingDay,
  isoIn,
  wallToMs,
} from '@/lib/diary/day';
import {
  DIARY_PROOF_HEADER,
  entryAad,
  importDataKey,
  kekFromPrf,
  manageProof,
  open as openEntry,
  openBytes,
  photoAad,
  seal,
  sealBytes,
  unwrapForPasskey,
  videoAad,
} from '@/lib/diary/crypto.mjs';
import { fragmentStart, fragmentTime, readInit } from '@/lib/diary/fmp4';
import { DIARY_DEV_HOST } from '@/lib/diary/headers.mjs';
import { presign } from '@/lib/diary/presign';
import {
  diaryEntryPlainSchema,
  type DiaryAudioType,
  type DiaryVideoRef,
} from '@/lib/diary/schema';
import type { PhotoRecord } from '@/lib/diary/store';
import { RECORDER_TYPES } from '@/lib/diary/video';
import { diaryPhotoRecordSchema } from '@/lib/validation';
import { freePort, launchBrowser, startServer, type Server } from '@/tests/e2e/server';
import {
  m4a,
  mp3,
  muxOggOpus,
  oggOpus,
  oggVorbis,
  wav,
} from '@/tests/helpers/audio-fixtures';
import {
  redisMissing,
  startLocalUpstash,
  type LocalUpstash,
} from '@/tests/helpers/upstash-bridge';
import {
  softAuthenticator,
  type Authenticator,
} from '@/tests/helpers/webauthn-authenticator';

if (redisMissing)
  throw new Error('npm run e2e:diary needs redis-server (brew install redis)');

const ZONE = 'Asia/Kolkata';
const MARKER = 'zebracorn42';
const FIRST = `first ${MARKER} over breakfast`;
const SECOND = `second ${MARKER} <b>as typed</b>`;
const AGENT = 'e2e agent';
const SHOTS = process.env.E2E_SCREENSHOTS;
const BUCKET = 'diary-e2e-backup';
const MIRROR_BUCKET = 'mirror-bucket';
const BACKUP_TOKEN = randomBytes(32).toString('hex');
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
let webkitBrowser: Browser | undefined;
let origin: string;
let anyFailed = false;
const analytics: string[] = [];

type FakeR2 = {
  url: string;
  objects: Map<string, Buffer>;
  /** While true, every PUT answers 503, as R2 does when it is down. */
  putsFail: boolean;
  /** PUTs answered 503 so far. */
  failedPuts: number;
  /** While true, a request through a signed link (X-Amz-Signature) answers 403, as R2 does to a bad one. */
  linksFail: boolean;
  /** While true, a PUT through a signed link (an upload slot) answers 403. */
  slotsFail: boolean;
  stop(): void;
};

/** The fake bucket's secret key, as the server is given it (R2_SECRET_ACCESS_KEY). */
const R2_SECRET = 'e2e';

/**
 * Whether a request through a signed link (SigV4 in the query) carries a
 * signature the server's key made for exactly this method, path and signed
 * header values, and is within its expiry: what R2 checks. A body of another
 * length than the slot signed sends another `content-length`, so it fails.
 */
function signedRightly(req: IncomingMessage, url: URL, key: string): boolean {
  const q = url.searchParams;
  const date = q.get('X-Amz-Date') ?? '';
  const at = new Date(
    date.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, '$1-$2-$3T$4:$5:$6Z')
  );
  const seconds = Number(q.get('X-Amz-Expires'));
  if (Number.isNaN(at.getTime()) || Date.now() > at.getTime() + seconds * 1000)
    return false;
  const [accessKeyId, , region] = (q.get('X-Amz-Credential') ?? '').split('/');
  const names = (q.get('X-Amz-SignedHeaders') ?? '').split(';');
  const method = req.method;
  if (method !== 'GET' && method !== 'PUT') return false;
  const expected = presign({
    method,
    endpoint: `http://${req.headers.host}`,
    path: `/${key}`,
    region,
    accessKeyId,
    secretAccessKey: R2_SECRET,
    seconds,
    now: at,
    headers: Object.fromEntries(
      names.filter((n) => n !== 'host').map((n) => [n, String(req.headers[n] ?? '')])
    ),
  });
  return (
    new URL(expected).searchParams.get('X-Amz-Signature') === q.get('X-Amz-Signature')
  );
}

const escapeXml = (s: string) =>
  s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/**
 * The S3 calls the diary makes (PUT, GET, HEAD, DELETE `/<bucket>/<key>`,
 * ListObjectsV2 as `GET /<bucket>?list-type=2&prefix=`, one page, and
 * DeleteObjects as `POST /<bucket>?delete`; path style),
 * in memory, so photos never reach Cloudflare or Backblaze. The server's own
 * calls are not checked; a request through a signed link (the page's reads
 * and upload slots) is, as R2 does (signedRightly), and answers 403 when
 * wrong. A PUT's Content-MD5, when sent, is checked, and its ETag is the MD5
 * of what it stored, as on R2 and B2; `If-None-Match: *` on a key that is
 * there answers 412. The page reads and writes through signed links from the
 * diary's origin, so every answer carries the CORS headers the bucket's rule
 * gives that origin, and a preflight (OPTIONS) answers 204.
 */
async function startFakeR2(): Promise<FakeR2> {
  const objects = new Map<string, Buffer>();
  const fake = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://r2');
    const key = decodeURIComponent(url.pathname.slice(1));
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const stored = objects.get(key);
    const body = Buffer.concat(chunks);
    const sentMd5 = req.headers['content-md5'];
    if (req.headers.origin) {
      res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
      res.setHeader('Access-Control-Allow-Methods', 'GET, PUT');
      res.setHeader('Access-Control-Allow-Headers', 'content-type, if-none-match');
    }
    const signed = url.searchParams.has('X-Amz-Signature');
    if (req.method === 'OPTIONS') res.writeHead(204).end();
    else if (
      signed &&
      (r2.linksFail ||
        (r2.slotsFail && req.method === 'PUT') ||
        !signedRightly(req, url, key))
    )
      res
        .writeHead(403, { 'Content-Type': 'application/xml' })
        .end(
          '<?xml version="1.0" encoding="UTF-8"?><Error><Code>SignatureDoesNotMatch</Code></Error>'
        );
    else if (req.method === 'PUT' && req.headers['if-none-match'] === '*' && stored)
      res
        .writeHead(412, { 'Content-Type': 'application/xml' })
        .end(
          '<?xml version="1.0" encoding="UTF-8"?><Error><Code>PreconditionFailed</Code></Error>'
        );
    else if (req.method === 'HEAD')
      res
        .writeHead(
          stored ? 200 : 404,
          stored
            ? {
                'Content-Type': 'application/octet-stream',
                'Content-Length': stored.length,
              }
            : {}
        )
        .end();
    else if (req.method === 'GET' && url.searchParams.get('list-type') === '2') {
      const bucketName = key.replace(/\/$/, '');
      const prefix = url.searchParams.get('prefix') ?? '';
      const contents = [...objects]
        .filter(([at]) => at.startsWith(`${bucketName}/${prefix}`))
        .sort(([a], [b]) => (a < b ? -1 : 1))
        .map(
          ([at, bytes]) =>
            `<Contents><Key>${escapeXml(at.slice(bucketName.length + 1))}</Key>` +
            `<ETag>&quot;${createHash('md5').update(bytes).digest('hex')}&quot;</ETag>` +
            `<Size>${bytes.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`
        );
      res
        .writeHead(200, { 'Content-Type': 'application/xml' })
        .end(
          '<?xml version="1.0" encoding="UTF-8"?>' +
            '<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
            `<Name>${escapeXml(bucketName)}</Name><Prefix>${escapeXml(prefix)}</Prefix>` +
            `<KeyCount>${contents.length}</KeyCount><MaxKeys>1000</MaxKeys>` +
            `<IsTruncated>false</IsTruncated>${contents.join('')}</ListBucketResult>`
        );
    } else if (
      req.method === 'PUT' &&
      sentMd5 !== undefined &&
      sentMd5 !== createHash('md5').update(body).digest('base64')
    ) {
      res
        .writeHead(400, { 'Content-Type': 'application/xml' })
        .end(
          '<?xml version="1.0" encoding="UTF-8"?><Error><Code>BadDigest</Code></Error>'
        );
    } else if (req.method === 'PUT' && r2.putsFail) {
      r2.failedPuts++;
      res
        .writeHead(503, { 'Content-Type': 'application/xml' })
        .end(
          '<?xml version="1.0" encoding="UTF-8"?><Error><Code>ServiceUnavailable</Code></Error>'
        );
    } else if (req.method === 'PUT') {
      objects.set(key, body);
      res
        .writeHead(200, { ETag: `"${createHash('md5').update(body).digest('hex')}"` })
        .end();
    } else if (req.method === 'DELETE') {
      objects.delete(key);
      res.writeHead(204).end();
    } else if (req.method === 'POST' && url.searchParams.has('delete')) {
      // DeleteObjects, quiet: every listed key goes, and no error is listed.
      const bucketName = key.replace(/\/$/, '');
      for (const [, at] of body.toString().matchAll(/<Key>([^<]*)<\/Key>/g))
        objects.delete(
          `${bucketName}/${at.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')}`
        );
      res
        .writeHead(200, { 'Content-Type': 'application/xml' })
        .end(
          '<?xml version="1.0" encoding="UTF-8"?>' +
            '<DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"></DeleteResult>'
        );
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
  const r2: FakeR2 = {
    url: `http://127.0.0.1:${port}`,
    objects,
    putsFail: false,
    failedPuts: 0,
    linksFail: false,
    slotsFail: false,
    stop: () => {
      fake.closeAllConnections();
      fake.close();
    },
  };
  return r2;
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
    DIARY_BACKUP_TOKEN: BACKUP_TOKEN,
    DIARY_MIRROR_ENDPOINT: bucket.url,
    DIARY_MIRROR_REGION: 'us-east-005',
    DIARY_MIRROR_BUCKET: MIRROR_BUCKET,
    DIARY_MIRROR_KEY_ID: 'e2e',
    DIARY_MIRROR_APPLICATION_KEY: 'e2e',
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
    await webkitBrowser?.close();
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
  const { page, errors } = await diaryPage(context);
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const authenticator = await addAuthenticator(cdp, hasPrf);
  const code = await openWithSetupCode(page);
  return { context, page, errors, cdp, authenticator, code };
}

/**
 * The context's page on the diary, its errors collected: every request to
 * neither the diary nor the bucket (its read links) answered with an empty
 * 204, any analytics request noted.
 */
async function diaryPage(
  context: BrowserContext
): Promise<{ page: Page; errors: string[] }> {
  // The page's clock starts at the real time, because entries carry the
  // server's real time; it still flows, and the idle test jumps it forward.
  await context.clock.install({ time: new Date() });
  await context.clock.resume();
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (/\/mx\/|posthog/.test(url.href)) analytics.push(url.href);
    return url.origin === origin || url.origin === new URL(bucket.url).origin
      ? route.continue()
      : route.fulfill({ status: 204 });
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
  return { page, errors };
}

/** Opens the page with a fresh one-time setup code in its fragment; returns the code. */
async function openWithSetupCode(page: Page): Promise<string> {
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
  return code;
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
 * Whether a blob: URL still loads in the page, as an image or as audio: the
 * CSP allows blob: for img-src and media-src only (connect-src is 'self' and
 * the bucket), so fetch() would fail either way.
 */
function stillOpens(
  page: Page,
  src: string,
  as: 'image' | 'audio' = 'image'
): Promise<boolean> {
  return page.evaluate(
    ([url, kind]) => {
      const { promise, resolve } = Promise.withResolvers<boolean>();
      const el = kind === 'audio' ? new Audio() : new Image();
      if (el instanceof HTMLAudioElement) {
        el.muted = true;
        el.preload = 'metadata';
        el.onloadedmetadata = () => resolve(true);
      } else el.onload = () => resolve(true);
      el.onerror = () => resolve(false);
      el.src = url;
      return promise;
    },
    [src, as] as const
  );
}

/** A request for file `id`'s sealed bytes, through its read link (the bucket) or its route. */
const readsFile = (id: string) => (url: URL) => url.pathname.endsWith(`/${id}`);

/**
 * Answers a read of a file's bytes with `status`, from the bucket or the
 * route; the CORS header lets a refusal from the bucket reach the page as
 * one, as the bucket's rule does.
 */
const refuseRead = (route: Route, status: number) =>
  route.fulfill({
    status,
    contentType: 'application/json',
    headers: { 'Access-Control-Allow-Origin': '*' },
    body: '{"error":"e2e"}',
  });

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
 * entry's time and its content (text from `texts`, audio, photos) sit, and the font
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
        ...li.querySelectorAll(
          'p, [role="group"][aria-label^="photos"], [role="group"][aria-label^="audio"]'
        ),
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
    assert.fail(
      `unlock failed: ${await notice.innerText()}; page errors: ${JSON.stringify(errors)}`
    );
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
    r.url().includes(`/diary/photos/${uploaded.photo}`)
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

  // The photo: ciphertext read straight from the bucket through a read link
  // the server signed for 5 minutes, decrypted and drawn in the page.
  const fetched = await photoFetched;
  const direct = new URL(fetched.url());
  assert.equal(direct.origin, new URL(bucket.url).origin);
  assert.equal(direct.pathname, `/${BUCKET}/diary/photos/${uploaded.photo}`);
  assert.equal(direct.searchParams.get('X-Amz-Expires'), '300');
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
  await passkeys.getByText('agent links stay on until you turn them off.').waitFor();
  // A link connected from elsewhere since the page listed them.
  const unseen = 'U'.repeat(16);
  await local.raw.send([
    'HSET',
    'diary:agents',
    unseen,
    JSON.stringify({
      v: 1,
      hash: 'h'.repeat(43),
      wrap: { v: 1, iv: 'i'.repeat(16), ct: 'c'.repeat(64), at: 1 },
      label: 'unseen',
      tz: ZONE,
      at: await page.evaluate(() => Date.now()),
    }),
  ]);
  await passkeys.getByRole('button', { name: 'yes, remove' }).click();
  await passkeys.getByRole('listitem').nth(1).waitFor({ state: 'detached' });
  // Removing a passkey lists the agents again.
  await page.getByRole('button', { name: 'turn off unseen' }).waitFor();
  await local.raw.send(['HDEL', 'diary:agents', unseen]);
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

// --- Audio ---------------------------------------------------------------------

type Engine = 'chrome' | 'webkit';

/** A file an agent sends: its bytes, the Content-Type it gives, and what the diary keeps it as. */
type AudioFile = {
  name: string;
  bytes: Uint8Array<ArrayBuffer>;
  type: string;
  t: DiaryAudioType;
};

type AudioFixtures = {
  ogg: AudioFile;
  long: AudioFile;
  wavMono: AudioFile;
  wavStereo: AudioFile;
  mp3: AudioFile;
  mp3v2: AudioFile;
  fmp4: AudioFile;
  mp4Video: AudioFile;
  webm: AudioFile;
  webmVideo: AudioFile;
  /** null without afconvert. */
  m4a: AudioFile | null;
  flac: AudioFile | null;
};

const AFCONVERT = '/usr/bin/afconvert';
const AFCONVERT_MISSING =
  !existsSync(AFCONVERT) &&
  'afconvert is not installed: the plain M4A and FLAC files were not tried';
const STORE_FAILED =
  'could not store the file; nothing was saved, try again in a few minutes';
/** 33 020 Opus packets of 20 ms: 660.4 s, "11:00" with or without the pre-skip. */
const LONG_PACKETS = 33_020;

/** A file as the agent sends it; its bytes must sniff as `t`, or the fixture is wrong. */
function audioFile(
  name: string,
  bytes: Uint8Array<ArrayBuffer>,
  type: string,
  t: DiaryAudioType
): AudioFile {
  assert.equal(sniffAudio(bytes), t, `${name} does not sniff as ${t}`);
  return { name, bytes, type, t };
}

/**
 * Runs in Chrome: one second of a 440 Hz tone at amplitude 0.01 as 20 ms Opus
 * packets from WebCodecs' AudioEncoder (48 kHz, mono), and 1.5 s recordings
 * of the same tone from MediaRecorder (fragmented MP4 with AAC, MP4 with
 * H.264 and AAC, WebM with Opus, WebM with VP8 and Opus), all base64.
 */
async function browserAudio(): Promise<{
  packets: string[];
  recorded: Record<string, string>;
}> {
  const b64 = (bytes: Uint8Array) => {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000)
      s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(s);
  };
  const RATE = 48_000;
  const packets: string[] = [];
  let failed: unknown = null;
  const encoder = new AudioEncoder({
    output: (chunk) => {
      const bytes = new Uint8Array(chunk.byteLength);
      chunk.copyTo(bytes);
      packets.push(b64(bytes));
    },
    error: (err) => {
      failed = err;
    },
  });
  encoder.configure({
    codec: 'opus',
    sampleRate: RATE,
    numberOfChannels: 1,
    bitrate: 24_000,
    opus: { frameDuration: 20_000 },
  });
  const tone = new Float32Array(RATE);
  for (let i = 0; i < RATE; i++)
    tone[i] = 0.01 * Math.sin((2 * Math.PI * 440 * i) / RATE);
  const data = new AudioData({
    format: 'f32',
    sampleRate: RATE,
    numberOfFrames: RATE,
    numberOfChannels: 1,
    timestamp: 0,
    data: tone,
  });
  encoder.encode(data);
  data.close();
  await encoder.flush();
  encoder.close();
  if (failed) throw failed;

  async function record(mimeType: string, video: boolean): Promise<string> {
    const audio = new AudioContext();
    const osc = audio.createOscillator();
    const gain = audio.createGain();
    gain.gain.value = 0.01;
    const out = audio.createMediaStreamDestination();
    osc.connect(gain).connect(out);
    osc.start();
    const tracks: MediaStreamTrack[] = out.stream.getAudioTracks();
    let paint: ReturnType<typeof setInterval> | undefined;
    if (video) {
      const canvas = document.createElement('canvas');
      canvas.width = 64;
      canvas.height = 48;
      const g = canvas.getContext('2d');
      if (!g) throw new Error('no 2d canvas');
      let hue = 0;
      const draw = () => {
        hue = (hue + 7) % 360;
        g.fillStyle = `hsl(${hue} 60% 50%)`;
        g.fillRect(0, 0, 64, 48);
      };
      draw();
      paint = setInterval(draw, 40);
      tracks.push(...canvas.captureStream(25).getVideoTracks());
    }
    const recorder = new MediaRecorder(new MediaStream(tracks), { mimeType });
    const parts: Blob[] = [];
    recorder.ondataavailable = (e) => parts.push(e.data);
    const stopped = Promise.withResolvers<void>();
    recorder.onstop = () => stopped.resolve();
    // MediaRecorder records in real time: 1.5 s of tone takes 1.5 s.
    const recorded = Promise.withResolvers<void>();
    setTimeout(recorded.resolve, 1500);
    recorder.start();
    await recorded.promise;
    recorder.stop();
    await stopped.promise;
    clearInterval(paint);
    osc.stop();
    await audio.close();
    return b64(new Uint8Array(await new Blob(parts).arrayBuffer()));
  }
  const kinds: [string, string, boolean][] = [
    ['fmp4', 'audio/mp4;codecs=mp4a.40.2', false],
    ['mp4Video', 'video/mp4;codecs=avc1.42E01E,mp4a.40.2', true],
    ['webm', 'audio/webm;codecs=opus', false],
    ['webmVideo', 'video/webm;codecs=vp8,opus', true],
  ];
  const recorded = Object.fromEntries(
    await Promise.all(
      kinds.map(async ([name, mime, video]) => [name, await record(mime, video)])
    )
  );
  return { packets, recorded };
}

/** `input` (a WAV) through macOS's afconvert with `args`; null without it. */
function afconvert(
  input: Uint8Array,
  args: string[],
  ext: string
): Uint8Array<ArrayBuffer> | null {
  if (AFCONVERT_MISSING) return null;
  const dir = mkdtempSync(join(tmpdir(), 'diary-audio-'));
  try {
    const from = join(dir, 'tone.wav');
    const to = join(dir, `tone.${ext}`);
    writeFileSync(from, input);
    execFileSync(AFCONVERT, [...args, from, to]);
    return new Uint8Array(readFileSync(to));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Every accepted kind of file, synthetic tones only: Opus packets from Chrome
 * muxed into Ogg in Node (one second, and 11 minutes of the same packets
 * repeated), MediaRecorder's MP4 and WebM, WAV and silent MP3 frames built in
 * Node, plain M4A and FLAC from afconvert.
 */
async function makeAudioFixtures(): Promise<AudioFixtures> {
  const context = await browser.newContext();
  let made: { packets: string[]; recorded: Record<string, string> };
  try {
    // WebCodecs needs a secure context: a blank page on the diary's origin.
    const url = `${origin}/e2e-audio-fixtures`;
    await context.route('**/*', (route) =>
      route.request().url() === url
        ? route.fulfill({
            contentType: 'text/html; charset=utf-8',
            body: '<!doctype html><title>fixtures</title>',
          })
        : route.fulfill({ status: 204 })
    );
    const page = await context.newPage();
    await page.goto(url);
    made = await page.evaluate(browserAudio);
  } finally {
    await context.close();
  }
  const packets = made.packets.map((p) => new Uint8Array(Buffer.from(p, 'base64')));
  assert.ok(packets.length >= 50, `${packets.length} Opus packets for a second`);
  const recorded = (name: string) =>
    new Uint8Array(Buffer.from(made.recorded[name], 'base64'));
  const tone = wav();
  const m4aBytes = afconvert(tone, ['-f', 'm4af', '-d', 'aac'], 'm4a');
  const flacBytes = afconvert(tone, ['-f', 'flac', '-d', 'flac'], 'flac');
  return {
    ogg: audioFile('Ogg Opus', muxOggOpus(packets), 'audio/ogg', 'audio/ogg'),
    long: audioFile(
      'Ogg Opus, 11 minutes',
      muxOggOpus(
        Array.from({ length: LONG_PACKETS }, (_, i) => packets[i % packets.length])
      ),
      'audio/ogg',
      'audio/ogg'
    ),
    wavMono: audioFile('WAV mono', tone, 'audio/wav', 'audio/wav'),
    wavStereo: audioFile('WAV stereo', wav({ channels: 2 }), 'audio/wav', 'audio/wav'),
    mp3: audioFile('MP3 (MPEG-1)', mp3({ id3: true }), 'audio/mpeg', 'audio/mpeg'),
    mp3v2: audioFile('MP3 (MPEG-2)', mp3({ mpeg2: true }), 'audio/mpeg', 'audio/mpeg'),
    fmp4: audioFile('M4A, fragmented', recorded('fmp4'), 'audio/mp4', 'audio/mp4'),
    mp4Video: audioFile('MP4 with video', recorded('mp4Video'), 'video/mp4', 'video/mp4'),
    webm: audioFile('WebM Opus', recorded('webm'), 'audio/webm', 'audio/webm'),
    webmVideo: audioFile(
      'WebM with video',
      recorded('webmVideo'),
      'video/webm',
      'video/webm'
    ),
    m4a: m4aBytes && audioFile('M4A', m4aBytes, 'audio/mp4', 'audio/mp4'),
    flac: flacBytes && audioFile('FLAC', flacBytes, 'audio/flac', 'audio/flac'),
  };
}

let fixturesMade: Promise<AudioFixtures> | undefined;
const audioFixtures = () => (fixturesMade ??= makeAudioFixtures());

/** Runs in the page before its scripts: every media element plays muted, so a night run makes no sound. */
function muteMedia(): void {
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
    this.muted = true;
    return play.call(this);
  };
}

type PasskeyJson = {
  id: string;
  rawId: string;
  response: Record<string, unknown>;
};

/**
 * Runs in a WebKit page before its scripts, which has no virtual
 * authenticator: navigator.credentials.create and .get ask the Node side
 * (`__diaryPasskey`, the software authenticator) for the ceremony's answer and
 * hand it back as the browser would, with PRF enabled on create and a fixed
 * 32-byte PRF output on get.
 */
function passkeyShim(): void {
  const toBytes = (s: unknown): ArrayBuffer =>
    Uint8Array.from(atob(String(s).replace(/-/g, '+').replace(/_/g, '/')), (c) =>
      c.charCodeAt(0)
    ).buffer;
  const toText = (source: BufferSource): string => {
    const bytes =
      source instanceof ArrayBuffer
        ? new Uint8Array(source)
        : new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
    let s = '';
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  };
  const ask = (kind: 'create' | 'get', challenge: BufferSource | undefined) => {
    if (!challenge) throw new TypeError('no challenge');
    const node = window as unknown as {
      __diaryPasskey(kind: string, challenge: string): Promise<PasskeyJson>;
    };
    return node.__diaryPasskey(kind, toText(challenge));
  };
  const credential = (json: PasskeyJson, extensions: object) => {
    const r = json.response;
    const response =
      'attestationObject' in r
        ? {
            clientDataJSON: toBytes(r.clientDataJSON),
            attestationObject: toBytes(r.attestationObject),
            getTransports: () => ['internal'],
          }
        : {
            clientDataJSON: toBytes(r.clientDataJSON),
            authenticatorData: toBytes(r.authenticatorData),
            signature: toBytes(r.signature),
            userHandle: null,
          };
    return {
      id: json.id,
      rawId: toBytes(json.rawId),
      type: 'public-key',
      authenticatorAttachment: 'platform',
      response,
      getClientExtensionResults: () => extensions,
    };
  };
  // On the prototype: WebKit does not see an own property set on
  // navigator.credentials from an init script when the page calls it.
  Object.defineProperty(CredentialsContainer.prototype, 'create', {
    configurable: true,
    value: async (o?: CredentialCreationOptions) =>
      credential(await ask('create', o?.publicKey?.challenge), {
        prf: { enabled: true },
      }),
  });
  Object.defineProperty(CredentialsContainer.prototype, 'get', {
    configurable: true,
    // A fresh buffer each time: the page zeroes the one it used.
    value: async (o?: CredentialRequestOptions) =>
      credential(await ask('get', o?.publicKey?.challenge), {
        prf: { results: { first: new Uint8Array(32).fill(0x5a).buffer } },
      }),
  });
}

/** WebKit's passkey: one software authenticator for this context, its counter rising. */
async function passkeyStandIn(context: BrowserContext): Promise<void> {
  const soft = softAuthenticator({ rpId: DIARY_DEV_HOST, origin });
  let device: Authenticator | undefined;
  let counter = 0;
  await context.exposeFunction('__diaryPasskey', (kind: string, challenge: string) => {
    if (kind === 'create') {
      device = soft.newAuthenticator(0);
      return soft.attest(device, challenge);
    }
    if (!device) throw new Error('no passkey made yet');
    return soft.assertion(device, challenge, ++counter);
  });
  await context.addInitScript(passkeyShim);
}

/**
 * An empty diary opened with a setup code at phone size in `engine`, with a
 * passkey (Chrome's virtual authenticator, or the WebKit stand-in), media muted.
 */
async function openAudioDiary(
  engine: Engine
): Promise<{ context: BrowserContext; page: Page; errors: string[] }> {
  await local.raw.send(['FLUSHALL']);
  const base = { timezoneId: ZONE, viewport: PHONE };
  let context: BrowserContext;
  if (engine === 'chrome') context = await browser.newContext(base);
  else {
    webkitBrowser ??= await webkit.launch();
    context = await webkitBrowser.newContext({
      ...base,
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
    });
    await passkeyStandIn(context);
  }
  await context.addInitScript(muteMedia);
  const { page, errors } = await diaryPage(context);
  if (engine === 'chrome') {
    const cdp = await context.newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    await addAuthenticator(cdp, true);
  }
  await openWithSetupCode(page);
  return { context, page, errors };
}

function sendAudio(link: string, bytes: Uint8Array<ArrayBuffer>, type: string) {
  return fetch(`${link}/audio`, {
    method: 'POST',
    headers: { 'Content-Type': type },
    body: bytes,
  });
}

/** Uploads `file` through the agent link's audio endpoint; its upload id. */
async function uploadAudio(
  link: string,
  file: AudioFile,
  type = file.type
): Promise<string> {
  const res = await sendAudio(link, file.bytes, type);
  const text = await res.text();
  assert.equal(res.status, 201, `${file.name} as ${type}: ${text}`);
  const body = JSON.parse(text) as { audio: string; expires_in: number };
  assert.match(body.audio, /^[A-Za-z0-9_-]{16}$/);
  assert.equal(body.expires_in, 3600);
  return body.audio;
}

type AgentTools = {
  tool(name: string, args: Record<string, unknown>): Promise<string>;
};

/** add_entry through the agent's MCP client; the new entry's id. */
async function saveEntry(
  agent: AgentTools,
  args: Record<string, unknown>
): Promise<string> {
  const text = await agent.tool('add_entry', args);
  const result: { structuredContent?: { id?: string } } = JSON.parse(text);
  const id = result.structuredContent?.id;
  assert.ok(id, text);
  return id;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

type Player = {
  name: string;
  button: Locator;
  row: Locator;
  slider: Locator;
  time: Locator;
  media: Locator;
};

/** One opened file's row in `group`, found by its accessible names. */
function player(group: Locator, name: string): Player {
  const button = group.getByRole('button', {
    name: new RegExp(`^(?:play|pause) ${escapeRe(name)}$`),
  });
  const row = button.locator('xpath=..');
  return {
    name,
    button,
    row,
    slider: row.getByRole('slider', { name: `position, ${name}`, exact: true }),
    time: row.locator(':scope > span').last(),
    media: row.locator('audio'),
  };
}

/** Polls `check` (real time, not the page's clock) until it holds. */
async function until(
  check: () => Promise<boolean>,
  what: string | (() => string),
  ms = 10_000
): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline)
      assert.fail(`timed out: ${typeof what === 'string' ? what : what()}`);
    await sleep(100);
  }
}

type Seen = { rose: boolean; ended: boolean; error: string };
/** A player's media element, with what `watch` saw of it. */
type Watched = HTMLMediaElement & { e2eSeen?: Seen };

/** Starts watching `p`'s media element: its time rising, its end, a decode error. */
function watch(p: Player): Promise<void> {
  return p.media.evaluate((el: Watched) => {
    const seen: Seen = { rose: false, ended: false, error: '' };
    el.e2eSeen = seen;
    el.addEventListener('timeupdate', () => {
      if (el.currentTime > 0) seen.rose = true;
    });
    el.addEventListener('ended', () => (seen.ended = true), { once: true });
    el.addEventListener('error', () => (seen.error = `media error ${el.error?.code}`), {
      once: true,
    });
  });
}

const seenBy = (p: Player) =>
  p.media.evaluate(
    (el: Watched) => el.e2eSeen ?? { rose: false, ended: false, error: 'not watched' }
  );

/**
 * Waits for the end `watch` saw; then the row is back at the start: the
 * button says play and the time is the total again. `lengthBefore` is the
 * duration the element gave before it played.
 */
async function endsAndResets(
  page: Page,
  p: Player,
  lengthBefore: number,
  ms: number
): Promise<void> {
  await until(
    async () => {
      const seen = await seenBy(p);
      return seen.ended || seen.error !== '';
    },
    `${p.name} did not end`,
    ms
  );
  const seen = await seenBy(p);
  assert.deepEqual(seen, { rose: true, ended: true, error: '' }, p.name);
  const duration = await p.media.evaluate((el: HTMLMediaElement) => el.duration);
  // A live-recorded WebM may learn its length only by playing to the end, and
  // WebKit may refine an Ogg file's estimate by a second; no more than that.
  const total = Number.isFinite(duration) && duration > 0 ? clock(duration) : '0:00';
  if (Number.isFinite(lengthBefore) && lengthBefore > 0)
    assert.ok(
      Math.abs(duration - lengthBefore) < 2,
      `${p.name}: its length went from ${lengthBefore} to ${duration}`
    );
  await page.getByRole('button', { name: `play ${p.name}`, exact: true }).waitFor();
  let shown = '';
  await until(
    async () => (shown = await p.time.innerText()) === total,
    () => `${p.name} back to ${total}, not ${shown}`
  );
}

/** Plays `p` from the start to its end. */
async function playToEnd(page: Page, p: Player): Promise<string> {
  const before = await p.time.innerText();
  assert.match(before, /^\d+:\d\d$/, `${p.name} shows ${before}`);
  const lengthBefore = await p.media.evaluate((el: HTMLMediaElement) => el.duration);
  await watch(p);
  const started = Date.now();
  await p.button.click();
  await endsAndResets(page, p, lengthBefore, 20_000);
  return `${((Date.now() - started) / 1000).toFixed(1)} s`;
}

/** Starts `p` and waits until it is playing. */
async function startPlaying(p: Player): Promise<void> {
  await p.button.click();
  await until(
    () => p.media.evaluate((el: HTMLMediaElement) => !el.paused && el.currentTime > 0),
    `${p.name} did not start`
  );
}

/**
 * After a lock: the element that was playing is paused, out of the page, with
 * no source, and its blob: URL no longer loads.
 */
async function stoppedAndGone(
  page: Page,
  el: ElementHandle<HTMLAudioElement>,
  url: string,
  errors: string[]
): Promise<void> {
  // HAVE_NOTHING, and no resource (NETWORK_EMPTY, or Chrome's NETWORK_NO_SOURCE):
  // load() with no source let go of the file.
  const state = await el.evaluate((media) => ({
    paused: media.paused,
    src: media.getAttribute('src'),
    released: media.networkState === 0 || media.networkState === 3,
    readyState: media.readyState,
    connected: media.isConnected,
  }));
  assert.deepEqual(state, {
    paused: true,
    src: null,
    released: true,
    readyState: 0,
    connected: false,
  });
  const seen = errors.length;
  assert.equal(
    await stillOpens(page, url, 'audio'),
    false,
    'the audio URL outlived the lock'
  );
  // The refused load's own console line.
  const refused = errors.splice(seen);
  assert.ok(
    refused.every((e) => /ERR_FILE_NOT_FOUND|blob/i.test(e)),
    JSON.stringify(refused)
  );
}

/** Runs in the page: `el`'s text colour, the first opaque background behind it, and their WCAG contrast. */
function contrastOf(el: Element): { color: string; background: string; ratio: number } {
  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  const g = canvas.getContext('2d', { willReadFrequently: true });
  if (!g) throw new Error('no 2d canvas');
  // Tailwind 4 writes oklch(); the canvas turns any CSS colour into sRGB bytes.
  const paint = (color: string) => {
    g.clearRect(0, 0, 1, 1);
    g.fillStyle = '#000';
    g.fillStyle = color;
    g.fillRect(0, 0, 1, 1);
    return [...g.getImageData(0, 0, 1, 1).data];
  };
  const color = getComputedStyle(el).color;
  const fg = paint(color);
  if (fg[3] !== 255) throw new Error(`translucent text: ${color}`);
  let background = '';
  let bg: number[] | null = null;
  for (let at: Element | null = el; at && !bg; at = at.parentElement) {
    const c = getComputedStyle(at).backgroundColor;
    const painted = paint(c);
    if (painted[3] === 255) [bg, background] = [painted, c];
  }
  if (!bg) [bg, background] = [[255, 255, 255, 255], 'the canvas (white)'];
  const lum = ([r, gr, b]: number[]) => {
    const lin = (v: number) => {
      const s = v / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * lin(r) + 0.7152 * lin(gr) + 0.0722 * lin(b);
  };
  const [hi, lo] = [lum(fg), lum(bg)].sort((a, b) => b - a);
  return { color, background, ratio: (hi + 0.05) / (lo + 0.05) };
}

/** An entry, light and dark, with a margin so a focus ring shows whole. */
async function entryShot(page: Page, el: Locator, name: string): Promise<void> {
  if (!SHOTS) return;
  await el.scrollIntoViewIfNeeded();
  const box = await el.boundingBox();
  assert.ok(box, `${name}: not on screen`);
  const view = page.viewportSize();
  assert.ok(view);
  const m = 12;
  const x = Math.max(0, box.x - m);
  const y = Math.max(0, box.y - m);
  const clip = {
    x,
    y,
    width: Math.min(view.width, box.x + box.width + m) - x,
    height: Math.min(view.height, box.y + box.height + m) - y,
  };
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    await page.screenshot({
      path: join(SHOTS, `${name}-${colorScheme}.png`),
      clip,
      animations: 'disabled',
    });
  }
  await page.emulateMedia({ colorScheme: 'light' });
}

type Spec = {
  shot: string;
  at: string;
  text?: string;
  /** Each file, with the Content-Type it is sent as when that is not its own. */
  audio: [AudioFile, string?][];
  photos?: number;
};

async function audioRun(engine: Engine, t: TestContext): Promise<void> {
  const f = await audioFixtures();
  if (AFCONVERT_MISSING) t.diagnostic(AFCONVERT_MISSING);
  const { context, page, errors } = await openAudioDiary(engine);
  await unlock(page, errors, createButton(page));
  const link = await connectAgent(page);
  const agent = mcpClient(link);
  await agent.initialize();

  // What the diary cannot play is refused at the door, with what it takes.
  for (const [bytes, type] of [
    [m4a({ codec: 'alac' }), 'audio/mp4'],
    [oggVorbis(), 'audio/ogg'],
  ] as const) {
    const res = await sendAudio(link, bytes, type);
    assert.equal(res.status, 415, type);
    assert.deepEqual(await res.json(), { error: NOT_AUDIO });
  }

  const today = dayIn(Date.now(), ZONE);
  // Yesterday: entries that can't straddle midnight however late it runs.
  const yesterday = dayIn(dayBounds(today, ZONE)[0] - 1, ZONE);
  const jpeg = await makePhoto();
  const photo = async () => {
    const res = await fetch(`${link}/photos`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/jpeg' },
      body: new Uint8Array(jpeg),
    });
    assert.equal(res.status, 201);
    return { upload: ((await res.json()) as { photo: string }).photo };
  };
  const texts = [
    'a short tone, with a few words beside it',
    'a tone, then two pictures of the same sky',
    'two recorded tones, one of them with moving colours',
    'a line of text and nothing else',
  ];
  const four = [f.flac, f.m4a, f.fmp4, f.mp4Video].filter((x) => x !== null);
  // Sniffs as M4A but holds no samples: no engine can play it, so the page
  // offers the decrypted file as a download.
  const unplayable = audioFile('empty.m4a', m4a(), 'audio/mp4', 'audio/mp4');
  const specs: Spec[] = [
    // A WhatsApp voice note as `voice.ogg`, then as `voice.opus`: curl sends
    // each with its own Content-Type, the bytes are the same.
    { shot: 'audio-only', at: '08:00', audio: [[f.ogg]] },
    { shot: 'audio-text', at: '08:30', text: texts[0], audio: [[f.ogg, 'audio/opus']] },
    {
      shot: 'audio-photos-text',
      at: '09:00',
      text: texts[1],
      audio: [[f.wavMono]],
      photos: 2,
    },
    { shot: 'three-audio', at: '09:30', audio: [[f.wavStereo], [f.mp3], [f.mp3v2]] },
    { shot: 'eleven-minutes', at: '10:00', audio: [[f.long]] },
    { shot: 'four-audio', at: '10:30', audio: four.map((x): [AudioFile] => [x]) },
    { shot: 'webm', at: '11:00', text: texts[2], audio: [[f.webm], [f.webmVideo]] },
    { shot: 'loading', at: '11:30', audio: [[f.ogg]] },
    { shot: 'failed', at: '12:00', audio: [[f.ogg]] },
    { shot: 'unplayable', at: '12:15', audio: [[unplayable]] },
    { shot: 'text-only', at: '12:30', text: texts[3], audio: [] },
  ];
  const saved: { entry: string; audio: string[] }[] = [];
  for (const spec of specs) {
    const audio: string[] = [];
    for (const [file, type] of spec.audio)
      audio.push(await uploadAudio(link, file, type));
    const photos = [];
    for (let i = 0; i < (spec.photos ?? 0); i++) photos.push(await photo());
    const entry = await saveEntry(agent, {
      at: `${yesterday}T${spec.at}`,
      ...(spec.text ? { text: spec.text } : {}),
      ...(audio.length ? { audio: audio.map((id) => ({ upload: id })) } : {}),
      ...(photos.length ? { photos } : {}),
    });
    saved.push({ entry, audio });
  }
  const at = (shot: string) => {
    const i = specs.findIndex((s) => s.shot === shot);
    assert.ok(i >= 0, shot);
    return i;
  };
  // The agent hears of audio, never what is in it.
  const read = await agent.tool('read_entries', { from: yesterday, to: yesterday });
  assert.match(read, /\(1 audio file\)/);
  assert.match(read, /\(2 photos, 1 audio file\)/);
  assert.match(read, /\(3 audio files\)/);
  assert.ok(!read.includes('"type":"audio"'), read);

  // One file whose bytes never arrive (it stays opening), one that storage
  // and the server both fail.
  const held: unknown[] = [];
  await context.route(readsFile(saved[at('loading')].audio[0]), (route) => {
    held.push(route);
  });
  const failId = saved[at('failed')].audio[0];
  await context.route(readsFile(failId), (route) => refuseRead(route, 500));

  await page.getByRole('button', { name: 'diary', exact: true }).click();
  const day = page.getByRole('region', {
    name: headingDay(yesterday, today),
    exact: true,
  });
  await day.waitFor();
  const rows = day.getByRole('listitem');
  await rows.nth(specs.length - 1).waitFor();
  assert.equal(await rows.count(), specs.length);
  const labels: string[] = [];
  const groups: Locator[] = [];
  const players: Player[][] = [];
  for (const [i, spec] of specs.entries()) {
    const row = rows.nth(i);
    // Files load as their entry nears the screen.
    await row.scrollIntoViewIfNeeded();
    const label = await row.locator('time').innerText();
    labels.push(label);
    const n = spec.audio.length;
    const group = row.getByRole('group', { name: `audio, ${label} entry`, exact: true });
    groups.push(group);
    const name = (k: number) => `audio ${k + 1} of ${n}, ${label} entry`;
    players.push(spec.audio.map((_, k) => player(group, name(k))));
    if (n === 0) {
      assert.equal(await group.count(), 0);
      continue;
    }
    try {
      if (spec.shot === 'loading')
        await group
          .getByRole('status', { name: `opening ${name(0)}`, exact: true })
          .waitFor();
      else if (spec.shot === 'failed')
        await group.getByText("(couldn't open this audio)", { exact: true }).waitFor();
      else if (spec.shot === 'unplayable')
        await group.getByText(/^can't play this audio here · download$/).waitFor();
      else for (const p of players[i]) await p.button.waitFor({ timeout: 15_000 });
    } catch (err) {
      throw new Error(`${spec.shot}: ${JSON.stringify(await row.innerText())}`, {
        cause: err,
      });
    }
  }
  assert.ok(held.length > 0, 'the held file was never asked for');
  for (const img of await day.locator('img').all()) await drawn(img);

  // The file no engine can play: a download of the decrypted original, named
  // by its id and stored type, whose blob: URL dies with the lock.
  const [unplayableId] = saved[at('unplayable')].audio;
  const download = groups[at('unplayable')].getByRole('link', {
    name: 'download',
    exact: true,
  });
  assert.equal(await download.getAttribute('download'), `audio-${unplayableId}.m4a`);
  const downloadUrl = (await download.getAttribute('href')) ?? '';
  assert.match(downloadUrl, /^blob:/);
  const [saving] = await Promise.all([page.waitForEvent('download'), download.click()]);
  // Off the link again, so the screens below show it at rest.
  await page.mouse.move(0, 0);
  assert.equal(saving.suggestedFilename(), `audio-${unplayableId}.m4a`);
  assert.deepEqual(
    new Uint8Array(readFileSync(await saving.path())),
    unplayable.bytes,
    'the download is not the file the agent sent'
  );
  // The diary page's own connect-src keeps fetch() off blob: URLs, so a plain
  // page of the same origin (blob: URLs are per origin) tries the URL, in a
  // tab of its own that closes again.
  await context.route(`${origin}/e2e-blob-probe`, (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><title>probe</title>',
    })
  );
  const downloadBytes = async (): Promise<number[] | null> => {
    const probe = await context.newPage();
    try {
      await probe.goto(`${origin}/e2e-blob-probe`);
      return await probe.evaluate(async (url) => {
        try {
          return [...new Uint8Array(await (await fetch(url)).arrayBuffer())];
        } catch {
          return null;
        }
      }, downloadUrl);
    } finally {
      await probe.close();
      await page.bringToFront();
    }
  };
  assert.deepEqual(await downloadBytes(), [...unplayable.bytes]);

  const long = players[at('eleven-minutes')][0];
  await long.slider.waitFor();
  // Its length as this engine reads it (WebKit may estimate an Ogg file's).
  const longTotal = await long.time.innerText();
  const longLength = await long.media.evaluate((el: HTMLMediaElement) => el.duration);
  // The slider's width at rest, beside the total alone.
  const restWidth = (await long.slider.boundingBox())?.width;
  t.diagnostic(`${engine}: the 11-minute file shows ${longTotal} before it plays`);
  assert.match(longTotal, /^1[01]:\d\d$/);
  assert.doesNotMatch(await day.innerText(), /Infinity|NaN/);

  // Text, then audio, then photos.
  const mixed = rows.nth(at('audio-photos-text'));
  const [said, heard, seen] = await Promise.all(
    [
      mixed.getByText(texts[1], { exact: true }),
      groups[at('audio-photos-text')],
      mixed.locator('[role="group"][aria-label^="photos"]'),
    ].map((l) => l.boundingBox())
  );
  assert.ok(said && heard && seen);
  assert.ok(
    said.y + said.height <= heard.y && heard.y + heard.height <= seen.y,
    JSON.stringify({ said, heard, seen })
  );

  // Even spacing, nothing sideways.
  assert.deepEqual(layoutProblems(await page.evaluate(measureTimeline, texts)), []);

  // Tap targets.
  for (const [what, el] of [
    ['play button', long.button],
    ['slider', long.slider],
  ] as const) {
    const box = await el.boundingBox();
    assert.ok(box, what);
    t.diagnostic(
      `${engine}: ${what} ${box.width.toFixed(1)} × ${box.height.toFixed(1)} px`
    );
    assert.ok(box.height >= 44, `${what} is ${box.height} px tall`);
    if (what === 'play button')
      assert.ok(box.width >= 44, `${what} is ${box.width} px wide`);
  }

  // Contrast, light and dark.
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    // transition-colors would otherwise be caught halfway from the last scheme.
    await page.evaluate(() => {
      // Transitions only: the loading pulse runs forever and cannot finish.
      for (const a of document.getAnimations())
        if (a instanceof CSSTransition) a.finish();
    });
    for (const [what, el] of [
      ['time', long.time],
      ['play icon', long.button],
      ['failure text', groups[at('failed')].getByText("(couldn't open this audio)")],
    ] as const) {
      const c = await el.evaluate(contrastOf);
      t.diagnostic(
        `${engine} ${colorScheme}: ${what} ${c.color} on ${c.background} = ${c.ratio.toFixed(2)}:1`
      );
      assert.ok(c.ratio >= 4.5, `${what} ${colorScheme}: ${c.ratio.toFixed(2)}:1`);
    }
  }
  await page.emulateMedia({ colorScheme: 'light' });

  // Screens of every state, before anything plays.
  const prefix = `audio-${engine}`;
  const screens = async (width: number) => {
    for (const [i, spec] of specs.entries())
      await entryShot(page, rows.nth(i), `${prefix}-${width}-${spec.shot}`);
    await shot(page, `${prefix}-${width}-timeline`);
  };
  await screens(PHONE.width);
  if (engine === 'chrome') {
    await page.setViewportSize({ width: 1280, height: 800 });
    await screens(1280);
    await page.setViewportSize(PHONE);
  }

  // The keyboard: Tab from the entry's time reaches the button, then the
  // slider, each with a visible ring; Space and Enter toggle. Safari's Tab
  // skips buttons unless its setting says otherwise; Option-Tab reaches them.
  const tab = engine === 'webkit' ? 'Alt+Tab' : 'Tab';
  const ring = (el: Locator) =>
    el.evaluate((node) => ({
      focused: node === document.activeElement && node.matches(':focus-visible'),
      shadow: getComputedStyle(node).boxShadow,
    }));
  const restButton = (await ring(long.button)).shadow;
  const restSlider = (await ring(long.slider)).shadow;
  await options(rows.nth(at('eleven-minutes'))).focus();
  await page.keyboard.press(tab);
  const onButton = await ring(long.button);
  assert.ok(onButton.focused, 'Tab did not reach the play button');
  assert.notEqual(onButton.shadow, restButton, 'no focus ring on the button');
  await page.keyboard.press(tab);
  const onSlider = await ring(long.slider);
  assert.ok(onSlider.focused, 'Tab did not reach the slider');
  assert.notEqual(onSlider.shadow, restSlider, 'no focus ring on the slider');
  await page.keyboard.press(`Shift+${tab}`);
  assert.ok((await ring(long.button)).focused);
  await entryShot(
    page,
    rows.nth(at('eleven-minutes')),
    `${prefix}-${PHONE.width}-focused-button`
  );
  await page.keyboard.press('Space');
  await page.getByRole('button', { name: `pause ${long.name}`, exact: true }).waitFor();
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: `play ${long.name}`, exact: true }).waitFor();
  assert.ok(await long.media.evaluate((el: HTMLMediaElement) => el.paused));

  // Every file plays to its end, the time rising and then back at the total.
  for (const [i, spec] of specs.entries()) {
    if (['eleven-minutes', 'loading', 'failed', 'unplayable'].includes(spec.shot))
      continue;
    for (const [k, p] of players[i].entries()) {
      await p.row.scrollIntoViewIfNeeded();
      const took = await playToEnd(page, p);
      const [file, type] = spec.audio[k];
      t.diagnostic(
        `${engine}: ${file.name} (stored ${file.t}, sent as ${type ?? file.type}) played to its end in ${took}`
      );
    }
  }

  // The 11-minute file: moved near its end on the slider, played out.
  await long.row.scrollIntoViewIfNeeded();
  const track = await long.slider.boundingBox();
  assert.ok(track);
  // 95% across the box: the thumb's travel stops short of its edges.
  await page.mouse.click(track.x + track.width * 0.95, track.y + track.height / 2);
  const nearEnd = () =>
    long.media.evaluate((el: HTMLMediaElement) => !el.seeking && el.currentTime > 600);
  await until(nearEnd, 'the slider did not move the 11-minute file near its end');
  // Not at its very end either: play() there would start it over.
  assert.ok(
    await long.media.evaluate((el: HTMLMediaElement) => el.currentTime < el.duration - 2),
    'the slider moved the 11-minute file to its very end'
  );
  await watch(long);
  await long.button.click();
  await page.getByRole('button', { name: `pause ${long.name}`, exact: true }).waitFor();
  // The slider stays put under the finger as the time grows to "elapsed / total".
  assert.equal((await long.slider.boundingBox())?.width, restWidth, 'the slider jumped');
  await until(
    async () => (await seenBy(long)).rose,
    'the 11-minute file did not play on from the slider'
  );
  assert.ok(await nearEnd(), 'playing went back to the start');
  assert.match(await long.time.innerText(), new RegExp(`^1[01]:\\d\\d / ${longTotal}$`));
  // Its time fits beside the slider at phone width.
  const fit = await long.row.evaluate((row) => {
    const r = row.getBoundingClientRect();
    const time = row.lastElementChild?.getBoundingClientRect();
    const slider = row.querySelector('input')?.getBoundingClientRect();
    return {
      rowRight: r.right,
      timeRight: time?.right ?? Infinity,
      sliderWidth: slider?.width ?? 0,
      width: window.innerWidth,
      scrollWidth: document.documentElement.scrollWidth,
    };
  });
  assert.ok(
    fit.timeRight <= fit.rowRight + 0.5 && fit.rowRight <= fit.width,
    JSON.stringify(fit)
  );
  assert.ok(fit.sliderWidth >= 80 && fit.scrollWidth <= fit.width, JSON.stringify(fit));
  await entryShot(
    page,
    rows.nth(at('eleven-minutes')),
    `${prefix}-${PHONE.width}-eleven-minutes-playing`
  );
  await endsAndResets(page, long, longLength, 40_000);
  t.diagnostic(
    `${engine}: ${f.long.name} (stored ${f.long.t}) played out from the slider`
  );

  // The lock, while it plays: stopped, its source gone, its URL dead; it plays after unlocking.
  const lockedOut = async (lock: () => Promise<void>) => {
    await long.row.scrollIntoViewIfNeeded();
    const src = await long.media.evaluate((el: HTMLMediaElement) => el.src);
    assert.match(src, /^blob:/);
    assert.equal(await stillOpens(page, src, 'audio'), true);
    await startPlaying(long);
    const el = (await long.media.elementHandle()) as ElementHandle<HTMLAudioElement>;
    await lock();
    await stoppedAndGone(page, el, src, errors);
    await unlock(page, errors);
    await rows.nth(at('eleven-minutes')).scrollIntoViewIfNeeded();
    await startPlaying(long);
    await long.button.click();
    await until(() => long.media.evaluate((m: HTMLMediaElement) => m.paused), 'pause');
  };
  await lockedOut(async () => {
    await page.getByRole('button', { name: 'lock', exact: true }).click();
    await unlockButton(page).waitFor();
    // Locked: the download row is gone and its file no longer loads.
    assert.equal(await page.getByText(/^can't play this audio here/).count(), 0);
    assert.equal(await downloadBytes(), null, 'the download URL outlived the lock');
  });
  // The idle lock: playing is not activity.
  await lockedOut(async () => {
    await page.clock.fastForward('15:30');
    await page.getByText('locked after 15 minutes without activity.').waitFor();
  });

  // Deleting the audio-only entry trashes its file: the read route forgets it.
  const gone = saved[at('audio-only')];
  const [goneId] = gone.audio;
  const record = JSON.parse(
    String(await local.raw.send(['HGET', 'diary:photos', goneId]))
  ) as {
    b: number;
  };
  const bytesBefore = Number(await local.raw.send(['GET', 'diary:photo-bytes']));
  assert.equal(await local.raw.send(['HGET', 'diary:entry-photos', gone.entry]), goneId);
  const first = rows.nth(at('audio-only'));
  await first.scrollIntoViewIfNeeded();
  await options(first).click();
  await first.getByRole('button', { name: /^delete the / }).click();
  await first.getByRole('button', { name: 'yes, delete' }).click();
  await rows.nth(specs.length - 1).waitFor({ state: 'detached' });
  assert.equal(await local.raw.send(['HGET', 'diary:entry-photos', gone.entry]), null);
  assert.notEqual(await local.raw.send(['ZSCORE', 'diary:photo-trash', goneId]), null);
  assert.equal(
    Number(await local.raw.send(['GET', 'diary:photo-bytes'])),
    bytesBefore - record.b
  );
  const after = await context.request.get(`${origin}/api/diary/audio/${goneId}`);
  assert.equal(after.status(), 404);

  // The bucket holds ciphertext only.
  const objects = [...bucket.objects].filter(([key]) =>
    key.startsWith(`${BUCKET}/diary/photos/`)
  );
  assert.ok(objects.length >= saved.flatMap((s) => s.audio).length);
  for (const [key, body] of objects) {
    assert.ok(!body.includes('OggS'), `${key} holds an Ogg page`);
    assert.ok(!body.includes('OpusHead'), `${key} holds an Opus header`);
  }

  // The page may play blob: media; the public site may not play any.
  const pageCsp =
    (await fetch(`${origin}/`)).headers.get('content-security-policy') ?? '';
  assert.match(pageCsp, /(?:^|; )media-src blob:(?:;|$)/);
  const siteCsp =
    (await fetch(`${server.base}/`)).headers.get('content-security-policy') ?? '';
  assert.ok(siteCsp, 'the site sent no CSP');
  assert.doesNotMatch(siteCsp, /media-src/);

  const unexpected = errors.filter(
    (e) =>
      e !== `500 GET /api/diary/audio/${failId}` &&
      e !== `500 GET /${BUCKET}/diary/photos/${failId}` &&
      !/Failed to load resource: the server responded with a status of 500/.test(e)
  );
  assert.deepEqual(unexpected, []);
  await context.close();
}

for (const engine of ['chrome', 'webkit'] as const)
  test(
    `audio an agent sends plays on the page, in ${engine === 'chrome' ? 'Chrome' : 'WebKit'} at phone width`,
    { skip: engine === 'webkit' && WEBKIT_MISSING, timeout: 300_000 },
    (t) => audioRun(engine, t)
  );

test('a file the bucket cannot store is refused, and nothing of it is left', async () => {
  const { context, page, errors } = await openDiary(true);
  await unlock(page, errors, createButton(page));
  const link = await connectAgent(page);
  // The bucket outlives FLUSHALL: start it empty too.
  bucket.objects.clear();
  const ogg = audioFile('Ogg Opus stub', oggOpus(), 'audio/ogg', 'audio/ogg');
  // One file stored first, so the counters a failure must leave alone are not empty.
  await uploadAudio(link, ogg);
  const state = async () => {
    const budgets = (
      (await local.raw.send(['KEYS', 'diary:photo-budget:*'])) as string[]
    ).sort();
    return {
      photos: await local.raw.send(['HGETALL', 'diary:photos']),
      pending: await local.raw.send([
        'ZRANGE',
        'diary:photo-pending',
        '0',
        '-1',
        'WITHSCORES',
      ]),
      bytes: await local.raw.send(['GET', 'diary:photo-bytes']),
      budgets: await Promise.all(
        budgets.map(async (key) => [
          key,
          await local.raw.send(['ZRANGE', key, '0', '-1', 'WITHSCORES']),
        ])
      ),
      objects: [...bucket.objects.keys()].sort(),
    };
  };
  const before = await state();
  assert.equal(before.budgets.length, 1, 'no budget for the connection');
  assert.equal(before.objects.length, 1);
  const asked = bucket.failedPuts;
  bucket.putsFail = true;
  let res: Response;
  try {
    res = await sendAudio(link, ogg.bytes, ogg.type);
  } finally {
    bucket.putsFail = false;
  }
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: STORE_FAILED });
  assert.ok(bucket.failedPuts > asked, 'the bucket was never asked');
  assert.deepEqual(await state(), before);
  assert.deepEqual(errors, []);
  await context.close();
});

// --- Second copy ---------------------------------------------------------------

test('the nightly backup and its second copy hold every claimed file, byte for byte, once', async () => {
  const { context, page, errors } = await openDiary(true);
  await unlock(page, errors, createButton(page));
  const link = await connectAgent(page);
  // The buckets outlive FLUSHALL: start them empty too.
  bucket.objects.clear();
  const agent = mcpClient(link);
  await agent.initialize();
  const jpeg = new Uint8Array(await makePhoto());
  const upload = async () => {
    const res = await fetch(`${link}/photos`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/jpeg' },
      body: jpeg,
    });
    assert.equal(res.status, 201);
    const uploaded: { photo: string } = await res.json();
    return uploaded.photo;
  };
  // A live entry's photo, a deleted entry's photo (in the trash), and an
  // upload no entry claimed.
  const kept = await upload();
  await saveEntry(agent, { text: 'kept', photos: [{ upload: kept }] });
  const trashed = await upload();
  const deleted = await saveEntry(agent, { text: 'gone', photos: [{ upload: trashed }] });
  await agent.tool('delete_entry', { id: deleted });
  const unclaimed = await upload();

  const trigger = (path: string) =>
    fetch(`${origin}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${BACKUP_TOKEN}` },
    });
  const backup = await trigger('/api/diary/backup');
  assert.equal(backup.status, 200);
  const { key }: { key: string } = await backup.json();

  const copied = [key, `diary/photos/${kept}`, `diary/photos/${trashed}`];
  const source = (k: string) => bucket.objects.get(`${BUCKET}/${k}`);
  const first = await trigger('/api/diary/mirror');
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), {
    files: 3,
    copied: 3,
    bytes: copied.reduce((sum, k) => sum + (source(k)?.length ?? 0), 0),
    pending: 0,
    failed: 0,
    error: null,
  });
  const mirrored = [...bucket.objects.keys()]
    .filter((at) => at.startsWith(`${MIRROR_BUCKET}/`))
    .sort();
  assert.deepEqual(mirrored, copied.map((k) => `${MIRROR_BUCKET}/${k}`).sort());
  for (const k of copied) {
    const original = source(k);
    assert.ok(original, `${k} is not in the backup bucket`);
    assert.deepEqual(bucket.objects.get(`${MIRROR_BUCKET}/${k}`), original, k);
  }
  assert.ok(source(`diary/photos/${unclaimed}`), 'the unclaimed upload is gone');

  const second = await trigger('/api/diary/mirror');
  assert.equal(second.status, 200);
  const again = (await second.json()) as Record<string, unknown>;
  assert.equal(again.copied, 0);
  assert.equal(again.pending, 0);
  assert.equal(again.failed, 0);
  assert.deepEqual(errors, []);
  await context.close();
});

// --- Video ---------------------------------------------------------------------

/** Chrome with a fake camera and microphone, granted without asking. */
let cameraChrome: Browser | undefined;
const IDLE_NOTICE = 'locked after 15 minutes without activity.';
const SAVE_FAILED = "couldn't save the video. it's still here.";

/**
 * Runs in a WebKit page before its scripts, which refuses getUserMedia under
 * Playwright: a camera made of a canvas (default portrait 720p) whose colour
 * keeps turning under moving squares, and a quiet tone, as one stream; one
 * camera listed. 720p is a phone camera's smallest usual size, and the size
 * at which an H.264 level 3.0 recorder writes nothing in WebKit. In Chrome it
 * stands in for a 1080p camera, which Chrome's fake device is not.
 */
function cameraStandIn(size = { width: 720, height: 1280 }): void {
  const open = () => {
    const canvas = document.createElement('canvas');
    canvas.width = size.width;
    canvas.height = size.height;
    const g = canvas.getContext('2d');
    if (!g) throw new Error('no 2d canvas');
    let hue = 0;
    const paint = () => {
      hue = (hue + 9) % 360;
      g.fillStyle = `hsl(${hue} 70% 50%)`;
      g.fillRect(0, 0, canvas.width, canvas.height);
      for (let i = 0; i < 24; i++) {
        g.fillStyle = `hsl(${(hue + i * 15) % 360} 80% 40%)`;
        g.fillRect(
          (i * 97 + hue * 3) % (size.width - 60),
          (i * 53 + hue * 5) % (size.height - 60),
          60,
          60
        );
      }
    };
    paint();
    setInterval(paint, 40);
    const audio = new AudioContext();
    const tone = audio.createOscillator();
    const gain = audio.createGain();
    gain.gain.value = 0.01;
    const out = audio.createMediaStreamDestination();
    tone.connect(gain).connect(out);
    tone.start();
    return new MediaStream([
      ...canvas.captureStream(25).getVideoTracks(),
      ...out.stream.getAudioTracks(),
    ]);
  };
  Object.defineProperty(MediaDevices.prototype, 'getUserMedia', {
    configurable: true,
    value: async () => open(),
  });
  Object.defineProperty(MediaDevices.prototype, 'enumerateDevices', {
    configurable: true,
    value: async () => [
      { kind: 'videoinput', deviceId: 'e2e', groupId: 'e2e', label: 'e2e camera' },
    ],
  });
}

type Recorded = Window & { __recorded: Blob[]; __tracks: MediaStreamTrack[] };

/**
 * Runs in the page before its scripts: every chunk MediaRecorder hands the
 * page is kept in `__recorded` too, and every track getUserMedia opens in
 * `__tracks`, so the test can compare stored bytes and see the camera off.
 */
function recordingTap(): void {
  const w = window as unknown as Recorded;
  w.__recorded = [];
  w.__tracks = [];
  const ask = MediaDevices.prototype.getUserMedia;
  Object.defineProperty(MediaDevices.prototype, 'getUserMedia', {
    configurable: true,
    value: async function (this: MediaDevices, c?: MediaStreamConstraints) {
      const stream = await ask.call(this, c);
      w.__tracks.push(...stream.getTracks());
      return stream;
    },
  });
  const Base = window.MediaRecorder;
  if (!Base) return;
  window.MediaRecorder = class extends Base {
    constructor(stream: MediaStream, options?: MediaRecorderOptions) {
      super(stream, options);
      this.addEventListener('dataavailable', (e) => w.__recorded.push(e.data));
    }
  };
}

type Made = Window & { __made: string[] };

/**
 * Runs in the page before its scripts, before recordingTap (whose recorder
 * extends this one): every MediaRecorder the page makes is listed in
 * `__made` by its mimeType, and one of the first type the page tries
 * (`first`), or of every type (`every`), hands the page nothing: its chunks
 * are stopped before any other listener sees them (its listener is the
 * first one added; Chrome runs a target's listeners in that order whether
 * they capture or not), as WebKit records nothing for a level its frame does
 * not fit, with no error.
 */
function silentRecorders(which: 'first' | 'every'): void {
  const w = window as unknown as Made;
  w.__made = [];
  const Base = window.MediaRecorder;
  if (!Base) return;
  let first: string | undefined;
  window.MediaRecorder = class extends Base {
    constructor(stream: MediaStream, options?: MediaRecorderOptions) {
      super(stream, options);
      const mime = options?.mimeType ?? '';
      w.__made.push(mime);
      first ??= mime;
      if (which === 'every' || mime === first)
        this.addEventListener('dataavailable', (e) => e.stopImmediatePropagation(), {
          capture: true,
        });
    }
  };
}

/** What the page's MediaRecorder made since `__recorded` was last emptied. */
function recordedBytes(page: Page): Promise<Buffer> {
  return page
    .evaluate(async () => {
      const blob = new Blob((window as unknown as Recorded).__recorded);
      let s = '';
      for (const b of new Uint8Array(await blob.arrayBuffer()))
        s += String.fromCharCode(b);
      return btoa(s);
    })
    .then((b64) => Buffer.from(b64, 'base64'));
}

/**
 * An empty diary in `engine` with a camera (Chrome's fake device, or the
 * WebKit stand-in), the recorder tapped and media muted, opened with a setup
 * code: Chrome at a laptop's size, WebKit at an iPhone's. Both use the
 * software passkey, whose PRF output is known (32 bytes of 0x5a), so the test
 * can open what the page stored and write as the owner from Node.
 */
async function openVideoDiary(
  engine: Engine,
  /** A canvas camera of this size in place of the engine's own (Chrome's fake device, WebKit's portrait 720p). */
  camera?: { width: number; height: number },
  /** Recorders that record nothing: of the first type the page tries, or of every type (silentRecorders). */
  silence?: 'first' | 'every'
): Promise<{ context: BrowserContext; page: Page; errors: string[] }> {
  await local.raw.send(['FLUSHALL']);
  bucket.objects.clear();
  // A case that failed mid-outage must not leave the next one's saves failing.
  bucket.putsFail = false;
  bucket.linksFail = false;
  bucket.slotsFail = false;
  let context: BrowserContext;
  if (engine === 'chrome') {
    cameraChrome ??= await launchBrowser([
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
    ]);
    context = await cameraChrome.newContext({
      timezoneId: ZONE,
      viewport: { width: 1280, height: 800 },
    });
    await passkeyStandIn(context);
  } else {
    webkitBrowser ??= await webkit.launch();
    context = await webkitBrowser.newContext({
      timezoneId: ZONE,
      viewport: PHONE,
      deviceScaleFactor: 2,
      isMobile: true,
      hasTouch: true,
    });
    await passkeyStandIn(context);
    if (!camera) await context.addInitScript(cameraStandIn);
  }
  if (camera) await context.addInitScript(cameraStandIn, camera);
  if (silence) await context.addInitScript(silentRecorders, silence);
  await context.addInitScript(recordingTap);
  await context.addInitScript(muteMedia);
  const { page, errors } = await diaryPage(context);
  await openWithSetupCode(page);
  return { context, page, errors };
}

/** The diary's data key and manage proof, from the software passkey's known PRF output. */
async function ownerKey(): Promise<{ key: CryptoKey; proof: string }> {
  const kek = await kekFromPrf(new Uint8Array(32).fill(0x5a));
  const [cid, wrapJson] = (await local.raw.send(['HGETALL', 'diary:keys'])) as string[];
  const raw = await unwrapForPasskey(kek, JSON.parse(wrapJson), cid);
  return { key: await importDataKey(raw.slice()), proof: await manageProof(raw) };
}

/** An entry's opened plaintext, as the page would read it. */
async function openedEntry(key: CryptoKey, id: string) {
  const stored = JSON.parse(
    String(await local.raw.send(['HGET', 'diary:entries', id]))
  ) as {
    iv: string;
    ct: string;
  };
  return diaryEntryPlainSchema.parse(
    JSON.parse(await openEntry(key, stored, entryAad(id)))
  );
}

/** A video entry's parts, opened from the bucket and joined in order. */
async function storedVideo(key: CryptoKey, parts: string[]): Promise<Buffer> {
  const opened: Uint8Array[] = [];
  for (const id of parts) {
    const body = bucket.objects.get(`${BUCKET}/diary/photos/${id}`);
    assert.ok(body, `part ${id} is not in the bucket`);
    opened.push(await openBytes(key, new Uint8Array(body), videoAad(id)));
  }
  return Buffer.concat(opened);
}

/** Every stored file record, parsed. */
async function fileRecords(): Promise<Record<string, PhotoRecord>> {
  const flat = (await local.raw.send(['HGETALL', 'diary:photos'])) as string[];
  const out: Record<string, PhotoRecord> = {};
  for (let i = 0; i < flat.length; i += 2) {
    const parsed = diaryPhotoRecordSchema.safeParse(JSON.parse(flat[i + 1]));
    assert.ok(parsed.success, `record ${flat[i]} does not parse: ${flat[i + 1]}`);
    out[flat[i]] = parsed.data;
  }
  return out;
}

/** The newest entry's id and its place in the timeline (ms). */
async function newestEntry(): Promise<{ id: string; score: number }> {
  const [id, score] = (await local.raw.send([
    'ZREVRANGE',
    'diary:timeline',
    '0',
    '0',
    'WITHSCORES',
  ])) as string[];
  assert.ok(id, 'the timeline is empty');
  return { id, score: Number(score) };
}

const videoGroups = (page: Page) => page.getByRole('group', { name: /^video, / });
const stopButton = (page: Page) => page.getByRole('button', { name: 'stop and save' });

/** Waits until the camera's picture reaches the preview: srcObject works under the page's CSP. */
async function previewLive(page: Page): Promise<void> {
  await until(
    () =>
      page
        .locator('video')
        .first()
        .evaluate((v: HTMLVideoElement) => v.videoWidth > 0),
    'the preview shows no picture'
  );
}

async function videoRun(engine: Engine): Promise<void> {
  const name = (s: string) => `video-${engine}-${s}`;
  const { context, page, errors } = await openVideoDiary(engine);
  await unlock(page, errors, createButton(page));

  // 1. Logged out, /record offers only the unlock, and never asks for the camera.
  await page.goto(`${origin}/record`);
  await unlockButton(page).waitFor();
  assert.equal(await page.locator('video').count(), 0);
  assert.equal(
    await page.evaluate(() => (window as unknown as Recorded).__tracks.length),
    0
  );
  await shot(page, name('locked'));

  // Each file's write to the bucket (through its upload slot) is held back a
  // little, so the progress shows. The recorder runs on the real clock, so
  // the waits below are real too.
  const toBucket = (url: URL) => url.origin === new URL(bucket.url).origin;
  const slowParts = (route: Route) =>
    route.request().method() === 'PUT'
      ? sleep(700).then(() => route.continue())
      : route.fallback();
  await page.route(toBucket, slowParts);

  // Unlock: the countdown runs, then it records.
  await unlockButton(page).click();
  await page.getByText(/^starts in [123]$/).waitFor({ timeout: 15_000 });
  await shot(page, name('countdown'));
  await stopButton(page).waitFor({ timeout: 10_000 });
  const startedNear = Date.now();
  await previewLive(page);
  await sleep(1500);
  await shot(page, name('recording'));
  await sleep(1500);
  await stopButton(page).click();
  await page.getByRole('progressbar').waitFor();
  // WebKit writes nothing, with no error, for a frame its H.264 level cannot hold.
  if (engine === 'webkit') {
    const took = (await recordedBytes(page)).length;
    assert.ok(took > 100_000, `the WebKit take is ${took} bytes`);
  }
  await shot(page, name('saving'));
  await page.waitForURL(`${origin}/`, { timeout: 30_000 });
  await page.unroute(toBucket, slowParts);
  const tile = videoGroups(page).first();
  await tile.waitFor();
  await entryShot(page, tile, name('tile'));
  await shot(page, name('timeline'));

  // Stored: ciphertext only, every record well-formed, timed at the start.
  const objects = [...bucket.objects].filter(([key]) =>
    key.startsWith(`${BUCKET}/diary/photos/`)
  );
  assert.ok(objects.length >= 2, `${objects.length} objects`);
  // The recording's first 32 bytes (its container header) appear in no object.
  // A 4-byte tag like 'ftyp' is found by chance in about one 4 MiB ciphertext
  // in a thousand; 32 bytes never are.
  const head = (await recordedBytes(page)).subarray(0, 32);
  assert.equal(head.length, 32);
  for (const [key, body] of objects) {
    assert.ok(!body.includes(head), `${key} holds the recording's header`);
  }
  const records = await fileRecords();
  assert.ok(Object.values(records).some((r) => r.k === 'v'));
  assert.ok(
    Object.values(records).every((r) => r.e !== null),
    'a file left pending'
  );
  const first = await newestEntry();
  assert.ok(
    Math.abs(first.score - startedNear) < 2000,
    `timed ${first.score - startedNear} ms from the start`
  );

  // 2. It plays to its end with its picture, from a blob: URL (a stream's
  // MediaSource is one too). Parts still held when the hold is lifted pass
  // through the unroute, and are then no longer the handler's to continue.
  const opening = (route: Route) =>
    sleep(1500)
      .then(() => route.continue())
      .catch(() => {});
  // Parts are read from the bucket through their links (the route is the fallback).
  const isPart = (url: URL) =>
    url.origin === new URL(bucket.url).origin ||
    url.pathname.startsWith('/api/diary/video/');
  await page.route(isPart, opening);
  await tile.getByRole('button', { name: /^play video, / }).click();
  await tile.getByRole('status').waitFor();
  await entryShot(page, tile, name('opening'));
  const video = tile.locator('video');
  // Opened: the status gives way to the video's first frame.
  await tile.getByRole('status').waitFor({ state: 'detached', timeout: 30_000 });
  await page.unroute(isPart, opening);
  await video.evaluate((el: HTMLVideoElement) => {
    const seen = { rose: false, ended: false, error: '' };
    (el as Watched).e2eSeen = seen;
    el.addEventListener('timeupdate', () => (seen.rose ||= el.currentTime > 0));
    el.addEventListener('ended', () => (seen.ended = true));
    el.addEventListener('error', () => (seen.error = String(el.error?.message)));
  });
  await until(
    () => video.evaluate((el: HTMLVideoElement) => el.videoWidth > 0),
    'the video shows no picture'
  );
  await entryShot(page, tile, name('playing'));
  await until(
    async () => (await video.evaluate((el: Watched) => el.e2eSeen?.ended)) === true,
    'the video did not play to its end',
    30_000
  ).catch(async (err: unknown) => {
    throw new Error(
      `${String(err)}: ${JSON.stringify(
        await video.evaluate((el: Watched) => ({
          ...el.e2eSeen,
          time: el.currentTime,
          duration: el.duration,
          paused: el.paused,
          ready: el.readyState,
          buffered: Array.from({ length: el.buffered.length }, (_, i) => [
            el.buffered.start(i),
            el.buffered.end(i),
          ]),
        }))
      )}`
    );
  });
  assert.equal(await video.evaluate((el: Watched) => el.e2eSeen?.rose), true);
  const src = await video.evaluate((el: HTMLVideoElement) => el.src);
  assert.match(src, /^blob:/);

  // 3. The stored parts open to exactly what was recorded.
  const { key, proof } = await ownerKey();
  const plain = await openedEntry(key, first.id);
  assert.equal(plain.via, 'record');
  const [ref] = plain.video ?? [];
  assert.ok(ref, 'the entry lists no video');
  assert.ok(ref.poster, 'the entry has no first frame');
  assert.ok(
    (await storedVideo(key, ref.parts)).equals(await recordedBytes(page)),
    'the stored video differs from what was recorded'
  );

  // An agent's video has one part, no first frame and no known length or
  // size, and may be WebM, whose length the engine learns only by seeking.
  const webm = (await audioFixtures()).webmVideo.bytes;
  const part = randomBytes(12).toString('base64url');
  const owner = {
    Origin: origin,
    [DIARY_PROOF_HEADER]: proof,
  };
  const put = await context.request.put(
    `${origin}/api/diary/files/${part}?t=video/webm`,
    {
      headers: { ...owner, 'Content-Type': 'application/octet-stream' },
      data: Buffer.from(await sealBytes(key, webm, videoAad(part))),
    }
  );
  assert.equal(put.status(), 201, await put.text());
  const agentEntry = randomBytes(12).toString('base64url');
  const agentAt = first.score - 60_000;
  const sealed = await seal(
    key,
    JSON.stringify({
      v: 1,
      text: '',
      at: isoIn(agentAt, ZONE),
      via: 'agent',
      video: [{ t: 'video/webm', parts: [part], ms: 0, w: 0, h: 0 }],
    }),
    entryAad(agentEntry)
  );
  const post = await context.request.post(`${origin}/api/diary/entries`, {
    headers: { ...owner, 'Content-Type': 'application/json' },
    data: { id: agentEntry, ...sealed, a: agentAt, files: [part] },
  });
  assert.equal(post.status(), 201, await post.text());

  // Lock: the video is gone and its URL dead.
  const seen = errors.length;
  await page.getByRole('button', { name: 'lock', exact: true }).click();
  await unlockButton(page).waitFor();
  assert.equal(await page.locator('video').count(), 0);
  assert.equal(
    await stillOpens(page, src, 'audio'),
    false,
    'the video URL outlived the lock'
  );
  errors.splice(seen);

  // After unlocking, the agent's WebM shows as a plain tile without a length and plays to its end.
  await unlock(page, errors);
  await until(async () => (await videoGroups(page).count()) === 2, "the agent's video");
  const agentTile = page.getByRole('group', {
    name: `video, ${formatTime(agentAt, ZONE)} entry`,
    exact: true,
  });
  // No first frame and no length: a plain tile with its play button only.
  assert.equal(await agentTile.locator('img').count(), 0);
  assert.equal(await agentTile.getByText(/^\d+:\d\d$/).count(), 0);
  await entryShot(page, agentTile, name('agent-tile'));
  await agentTile.getByRole('button', { name: /^play video, / }).click();
  const agentVideo = agentTile.locator('video');
  await agentVideo.waitFor({ timeout: 30_000 });
  await agentVideo.evaluate((el: HTMLVideoElement) => {
    const seen = { rose: false, ended: false, error: '' };
    (el as Watched).e2eSeen = seen;
    el.addEventListener('timeupdate', () => (seen.rose ||= el.currentTime > 0));
    el.addEventListener('ended', () => (seen.ended = true));
    el.addEventListener('error', () => (seen.error = String(el.error?.message)));
  });
  await until(
    async () => (await agentVideo.evaluate((el: Watched) => el.e2eSeen?.ended)) === true,
    "the agent's WebM did not play to its end",
    30_000
  );
  assert.ok(
    Number.isFinite(await agentVideo.evaluate((el: HTMLVideoElement) => el.duration)),
    'the WebM never learned its length'
  );
  await page.getByRole('button', { name: 'lock', exact: true }).click();
  await unlockButton(page).waitFor();

  // 4. Storage down: the recording stays, nothing is counted, and it saves later.
  await unlock(page, errors);
  const state = async () => ({
    objects: [...bucket.objects.keys()].sort(),
    pending: (await local.raw.send([
      'ZRANGE',
      'diary:photo-pending',
      '0',
      '-1',
    ])) as string[],
    bytes: await local.raw.send(['GET', 'diary:photo-bytes']),
  });
  const before = await state();
  bucket.putsFail = true;
  await page.getByRole('button', { name: 'record', exact: true }).click();
  await stopButton(page).waitFor({ timeout: 15_000 });
  await sleep(1500);
  await stopButton(page).click();
  await page.getByText(SAVE_FAILED).waitFor({ timeout: 30_000 });
  await shot(page, name('failed'));
  // Nothing is stored and the server's own write undid its count. The upload
  // slot the bucket refused stays pending and counted, as its link may still
  // write until it expires (the purge of expired uploads drops it): exactly
  // that one record, and exactly its bytes.
  const failed = await state();
  assert.deepEqual(failed.objects, before.objects);
  assert.deepEqual(before.pending, []);
  assert.equal(failed.pending.length, 1, `pending: ${String(failed.pending)}`);
  const slot = (await fileRecords())[failed.pending[0]];
  assert.ok(slot, 'the kept slot has no record');
  assert.equal(slot.e, null);
  assert.equal(slot.k, 'v');
  assert.equal(Number(failed.bytes), Number(before.bytes) + slot.b);
  const copy = page.getByRole('link', { name: 'save a copy' });
  assert.match((await copy.getAttribute('href')) ?? '', /^blob:/);
  assert.match(
    (await copy.getAttribute('download')) ?? '',
    /^video-\d{4}-\d{2}-\d{2}\.(mp4|webm)$/
  );
  bucket.putsFail = false;
  await page.getByRole('button', { name: 'try again' }).click();
  await page.waitForURL(`${origin}/`, { timeout: 30_000 });
  await until(async () => (await videoGroups(page).count()) === 3, 'the retried video');
  errors.splice(seen);

  // Discard, after a failed save, throws the recording away and stores nothing.
  bucket.putsFail = true;
  await page.getByRole('button', { name: 'record', exact: true }).click();
  await stopButton(page).waitFor({ timeout: 15_000 });
  await sleep(1500);
  await stopButton(page).click();
  await page.getByText(SAVE_FAILED).waitFor({ timeout: 30_000 });
  bucket.putsFail = false;
  const kept = await state();
  await page.getByRole('button', { name: 'discard' }).click();
  await page.getByRole('button', { name: 'yes, discard' }).click();
  await page.getByRole('button', { name: 'start recording' }).waitFor();
  assert.deepEqual(await state(), kept);
  errors.splice(seen);

  // The session ends elsewhere mid-save: the recording is held through the
  // lock, the page asks before it is closed, and after unlocking it saves
  // once, its parts whole and in order.
  await page.goto(`${origin}/`);
  await unlock(page, errors);
  await page.evaluate(() => ((window as unknown as Recorded).__recorded = []));
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  const stall = (route: Route) => held.then(() => route.continue());
  await page.route('**/api/diary/files/**', stall);
  await page.getByRole('button', { name: 'record', exact: true }).click();
  await stopButton(page).waitFor({ timeout: 15_000 });
  await sleep(1500);
  await stopButton(page).click();
  await page.getByRole('progressbar').waitFor();
  // The idle lock never fires while saving, however long it takes.
  await page.clock.fastForward('16:00');
  await sleep(500);
  assert.equal(await page.getByText(IDLE_NOTICE).count(), 0, 'idle-locked while saving');
  const ended = await context.request.post(`${origin}/api/diary/lock`, {
    headers: { Origin: origin },
  });
  assert.ok(ended.ok(), `lock answered ${ended.status()}`);
  release();
  await page.getByText('a recording is waiting. unlock to finish saving it.').waitFor({
    timeout: 30_000,
  });
  await page.unroute('**/api/diary/files/**', stall);
  const { promise: asked, resolve: answer } = Promise.withResolvers<string>();
  page.once('dialog', (d) => {
    answer(d.type());
    void d.dismiss();
  });
  await page.close({ runBeforeUnload: true });
  assert.equal(
    await Promise.race([asked, sleep(5000).then(() => 'no prompt')]),
    'beforeunload'
  );
  assert.equal(page.isClosed(), false, 'the page closed with a recording waiting');
  // Unlocking opens the record screen on the held recording, never a countdown.
  await unlockButton(page).click();
  await page.getByRole('button', { name: 'try again' }).waitFor({ timeout: 15_000 });
  assert.equal(await page.getByText(/^starts in [123]$/).count(), 0);
  await page.getByRole('button', { name: 'try again' }).click();
  await page.waitForURL(`${origin}/`, { timeout: 30_000 });
  await until(async () => (await videoGroups(page).count()) === 4, 'the held video');
  const resumed = await newestEntry();
  const resumedRef = (await openedEntry(key, resumed.id)).video?.[0];
  assert.ok(resumedRef);
  assert.equal(
    new Set(resumedRef.parts).size,
    resumedRef.parts.length,
    'a part listed twice'
  );
  assert.ok(
    (await storedVideo(key, resumedRef.parts)).equals(await recordedBytes(page)),
    'the held video was stored differently from what was recorded'
  );
  // The resumed save left nothing pending: only the two refused slots of the
  // outage above are, until they expire.
  assert.equal(kept.pending.length, 2);
  assert.deepEqual(
    await local.raw.send(['ZRANGE', 'diary:photo-pending', '0', '-1']),
    kept.pending
  );
  errors.splice(seen);

  // 5. Esc in the countdown cancels: the camera stays ready, nothing recorded.
  await page.evaluate(() => ((window as unknown as Recorded).__recorded = []));
  await page.getByRole('button', { name: 'record', exact: true }).click();
  await page.getByText(/^starts in [123]$/).waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'start recording' }).waitFor();
  await sleep(4000);
  assert.equal(await stopButton(page).count(), 0, 'it recorded after the cancel');
  assert.equal(
    await page.evaluate(() => (window as unknown as Recorded).__recorded.length),
    0
  );
  await shot(page, name('ready'));

  // A stop pressed the instant recording starts (a double-click on the one
  // button) is ignored, so no empty recording is ever held; a later stop saves.
  await page.getByRole('button', { name: 'start recording' }).click();
  await stopButton(page).click();
  await sleep(700);
  assert.equal(await stopButton(page).count(), 1, 'the instant stop ended the recording');
  await sleep(800);
  await stopButton(page).click();
  await page.waitForURL(`${origin}/`, { timeout: 30_000 });
  await until(
    async () => (await videoGroups(page).count()) === 5,
    'the double-clicked video'
  );
  await page.getByRole('button', { name: 'record', exact: true }).click();
  await page.getByText(/^starts in [123]$/).waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'start recording' }).waitFor();

  // 7. Locking from the ready camera turns every track off.
  await page.getByRole('button', { name: 'lock', exact: true }).click();
  await unlockButton(page).waitFor();
  assert.deepEqual(
    await page.evaluate(() => [
      ...new Set((window as unknown as Recorded).__tracks.map((t) => t.readyState)),
    ]),
    ['ended']
  );

  // 6. Five minutes stop and save by themselves, and recording keeps the idle
  // lock away; the page's clock now runs 14 minutes ahead of the server's.
  await page.goto(`${origin}/`);
  await unlock(page, errors);
  await page.clock.fastForward('14:00');
  await page.getByRole('button', { name: 'record', exact: true }).click();
  await stopButton(page).waitFor({ timeout: 15_000 });
  // The recorder has handed over its first chunk: the jump below would
  // otherwise also run out the 3 s in which a recorder must give data
  // (EMPTY_RECORDING_MS) and drop it for the next type.
  await until(
    () =>
      page.evaluate(() =>
        (window as unknown as Recorded).__recorded.some((b) => b.size > 0)
      ),
    'the recorder gave nothing'
  );
  await page.clock.fastForward('05:00');
  await page.waitForURL(`${origin}/`, { timeout: 30_000 });
  await until(
    async () => (await videoGroups(page).count()) === 6,
    'the five-minute video'
  );
  assert.equal(await page.getByText(IDLE_NOTICE).count(), 0);
  const last = await newestEntry();
  assert.ok(last.score <= Date.now(), 'an entry placed ahead of the server clock');
  assert.ok(last.score > first.score);

  // 8. Only the diary host may use the camera; the site and the bare path are not the recorder.
  const policy = async (url: string) =>
    (await fetch(url)).headers.get('permissions-policy') ?? '';
  assert.match(await policy(`${origin}/record`), /camera=\(self\), microphone=\(self\)/);
  assert.match(await policy(`${server.base}/`), /camera=\(\), microphone=\(\)/);
  assert.equal((await fetch(`${server.base}/record`)).status, 404);
  assert.equal((await fetch(`${origin}/diary/record`)).status, 404);

  assert.deepEqual(
    errors.filter((e) => !/\/api\/diary\/files\/|status of 50\d/.test(e)),
    []
  );
  await context.close();
}

for (const engine of ['chrome', 'webkit'] as const)
  test(
    `a video recorded on /record saves, plays and survives a storage outage, in ${engine === 'chrome' ? 'Chrome' : 'WebKit'}`,
    { skip: engine === 'webkit' && WEBKIT_MISSING, timeout: 300_000 },
    () => videoRun(engine)
  );

/** Records one take of about `ms` on the record screen, from the open timeline; the entry it saved. */
async function recordTake(
  page: Page,
  ms: number
): Promise<{ id: string; score: number }> {
  await page.getByRole('button', { name: 'record', exact: true }).click();
  await stopButton(page).waitFor({ timeout: 15_000 });
  await previewLive(page);
  await sleep(ms);
  await stopButton(page).click();
  await page.waitForURL(`${origin}/`, { timeout: 60_000 });
  return newestEntry();
}

/** A video entry opened by the owner: its reference, its whole file and its first frame. */
type OpenedVideo = {
  id: string;
  /** The entry's place in the timeline (ms). */
  at: number;
  ref: DiaryVideoRef;
  bytes: Buffer;
  poster: Buffer | null;
};

/** The first video of the entry `id` (placed at `at`), opened from the store and the bucket. */
async function openedVideo(
  key: CryptoKey,
  { id, score }: { id: string; score: number }
): Promise<OpenedVideo> {
  const [ref] = (await openedEntry(key, id)).video ?? [];
  assert.ok(ref, `entry ${id} lists no video`);
  let poster: Buffer | null = null;
  if (ref.poster) {
    const body = bucket.objects.get(`${BUCKET}/diary/photos/${ref.poster.id}`);
    assert.ok(body, `poster ${ref.poster.id} is not in the bucket`);
    poster = Buffer.from(
      await openBytes(key, new Uint8Array(body), photoAad(ref.poster.id))
    );
  }
  return { id, at: score, ref, bytes: await storedVideo(key, ref.parts), poster };
}

type Owner = { key: CryptoKey; proof: string };

/** The headers the open page sends on a write: its origin and the manage proof. */
const ownerHeaders = ({ proof }: Owner) => ({
  Origin: origin,
  [DIARY_PROOF_HEADER]: proof,
});

/** Seals `plain` under a new id and stores it as the owner's pending file, as the page does; the id. */
async function putOwnerFile(
  context: BrowserContext,
  owner: Owner,
  plain: Uint8Array<ArrayBuffer>,
  aad: (id: string) => string,
  query: Record<string, string>
): Promise<string> {
  const id = randomBytes(12).toString('base64url');
  const res = await context.request.put(
    `${origin}/api/diary/files/${id}?${new URLSearchParams(query)}`,
    {
      headers: { ...ownerHeaders(owner), 'Content-Type': 'application/octet-stream' },
      data: Buffer.from(await sealBytes(owner.key, plain, aad(id))),
    }
  );
  assert.equal(res.status(), 201, await res.text());
  return id;
}

/**
 * Stores `video.bytes` again as a new recorded entry at `video.at`, written as
 * the owner from Node the way the record screen writes one: the file cut into
 * `parts` consecutive slices of equal length (the last one shorter by the
 * remainder), each sealed under its own id, its first frame too, then the
 * entry that claims them. `video` may come from another engine's recording.
 * `starts`, when given, is where each part starts instead (the first at 0).
 */
async function writeVideoEntry(
  context: BrowserContext,
  owner: Owner,
  video: Pick<OpenedVideo, 'at' | 'bytes' | 'poster'> & {
    ref: Omit<DiaryVideoRef, 'parts'>;
  },
  parts: number,
  starts?: number[]
): Promise<{ id: string; parts: string[] }> {
  const { bytes, ref } = video;
  assert.ok(bytes.length >= parts, `${bytes.length} bytes cannot make ${parts} parts`);
  const size = Math.ceil(bytes.length / parts);
  const from = starts ?? Array.from({ length: parts }, (_, i) => i * size);
  assert.equal(from[0], 0);
  assert.ok(from.every((at, i) => at < (from[i + 1] ?? bytes.length)));
  const ids: string[] = [];
  for (const [i, at] of from.entries())
    ids.push(
      await putOwnerFile(
        context,
        owner,
        new Uint8Array(bytes.subarray(at, from[i + 1] ?? bytes.length)),
        videoAad,
        { t: ref.t }
      )
    );
  assert.equal(ids.length, parts);
  let poster: DiaryVideoRef['poster'];
  if (video.poster && ref.poster) {
    const { w, h } = ref.poster;
    const id = await putOwnerFile(
      context,
      owner,
      new Uint8Array(video.poster),
      photoAad,
      { t: 'image/jpeg', w: String(w), h: String(h) }
    );
    poster = { id, t: 'image/jpeg', w, h };
  }
  const entry: DiaryVideoRef = {
    t: ref.t,
    parts: ids,
    ms: ref.ms,
    w: ref.w,
    h: ref.h,
    ...(poster && { poster }),
  };
  const id = randomBytes(12).toString('base64url');
  const sealed = await seal(
    owner.key,
    JSON.stringify({
      v: 1,
      text: '',
      at: isoIn(video.at, ZONE),
      via: 'record',
      video: [entry],
    }),
    entryAad(id)
  );
  const res = await context.request.post(`${origin}/api/diary/entries`, {
    headers: { ...ownerHeaders(owner), 'Content-Type': 'application/json' },
    data: { id, ...sealed, a: video.at, files: poster ? [...ids, poster.id] : ids },
  });
  assert.equal(res.status(), 201, await res.text());
  return { id, parts: ids };
}

/** Deletes the entry `id` as the owner. */
async function deleteEntryAsOwner(
  context: BrowserContext,
  owner: Owner,
  id: string
): Promise<void> {
  const res = await context.request.delete(`${origin}/api/diary/entries/${id}`, {
    headers: ownerHeaders(owner),
  });
  assert.equal(res.status(), 200, await res.text());
}

// The delays production adds, measured on 2026-12-13 (docs: the playback
// plan's "What was measured" table): one 4 MiB part read through the site's
// function (India → Vercel's bom1 edge → the function in iad1 → R2 in APAC →
// back) took 2.45 to 3.02 s, mean 2.83 s (`vercel logs requests`, V's own
// play, 6 parts); a call to the function with no work 0.34 to 0.49 s warm
// (curl, 5 tries); the same sealed part read straight from R2 0.26 s
// (GetObject × 4). Injected with context.route.
const VIA_SERVER_PART_MS = 2830;
const API_CALL_MS = 450;
const DIRECT_PART_MS = 260;
/** Tap to first frame, at most, on home Wi-Fi. */
const FIRST_FRAME_TARGET_MS = 2000;
/** On since the direct reads landed (plan step 5); before them the timing was only printed. */
const ASSERT_FIRST_FRAME = true;

/** Holds every request in `context` that production makes slow by the time it takes there. */
async function productionDelays(context: BrowserContext): Promise<void> {
  const held = (ms: number) => (route: Route) => sleep(ms).then(() => route.continue());
  const here = (url: URL, path: (p: string) => boolean) =>
    url.origin === origin && path(url.pathname);
  await context.route(
    (url) => here(url, (p) => p.startsWith('/api/diary/video/')),
    held(VIA_SERVER_PART_MS)
  );
  await context.route(
    (url) => here(url, (p) => p === '/api/diary/files'),
    held(API_CALL_MS)
  );
  await context.route(
    (url) => here(url, (p) => p.startsWith('/api/diary/files/')),
    (route) =>
      route.request().method() === 'POST' ? held(API_CALL_MS)(route) : route.fallback()
  );
  // Registered after diaryPage's catch-all, so it runs first and lets the
  // bucket's requests through (continue, not fallback).
  await context.route(
    (url) => url.origin === new URL(bucket.url).origin,
    held(DIRECT_PART_MS)
  );
}

type Timed = Window & {
  __timing?: { frame: number; videos: number };
  __timingClick?(): Promise<void>;
};

/**
 * From the tap on `tile`'s play button to its video's first frame, and to the
 * end of the last of `parts` arriving, read through the site or straight
 * from the bucket, in ms. The tap and the frame are both timed on the page's
 * real clock (its Date and performance.now are the installed clock's); the
 * downloads in Node, from the moment the page reports the tap.
 */
async function timeFirstFrame(
  page: Page,
  tile: Locator,
  parts: string[]
): Promise<{ firstFrame: number; downloadEnd: number }> {
  let tapped = 0;
  await page.exposeFunction('__timingClick', () => {
    tapped = Date.now();
  });
  const finished = new Map<string, number>();
  const bucketOrigin = new URL(bucket.url).origin;
  page.on('requestfinished', (req) => {
    const url = new URL(req.url());
    const part = parts.find((id) => url.pathname.endsWith(`/${id}`));
    if (
      part &&
      req.method() === 'GET' &&
      (url.origin === bucketOrigin ||
        (url.origin === origin && url.pathname.startsWith('/api/diary/video/')))
    )
      finished.set(part, Date.now());
  });
  const button = tile.getByRole('button', { name: /^play video, / });
  await button.evaluate((el) => {
    const w = window as unknown as Timed;
    const timing = { frame: -1, videos: 0 };
    w.__timing = timing;
    const group = el.closest('[role="group"]');
    if (!group) throw new Error('the play button is in no tile');
    el.addEventListener(
      'click',
      () => {
        // A new event's timeStamp is the page's real now: performance.now
        // is the installed clock's, Playwright's input events carry a
        // timeStamp of their own, and the frame callback's `now` came out
        // seconds before the tap in both engines.
        const now = () => new Event('now').timeStamp;
        const tap = now();
        void w.__timingClick?.();
        const at = () => {
          if (timing.frame < 0) timing.frame = now() - tap;
        };
        const armed = new WeakSet<HTMLVideoElement>();
        const arm = (v: HTMLVideoElement) => {
          if (armed.has(v)) return;
          armed.add(v);
          timing.videos++;
          if ('requestVideoFrameCallback' in v) v.requestVideoFrameCallback(at);
          else
            (v as HTMLVideoElement).addEventListener('loadeddata', at, {
              once: true,
            });
        };
        group.querySelectorAll('video').forEach(arm);
        new MutationObserver(() => group.querySelectorAll('video').forEach(arm)).observe(
          group,
          { childList: true, subtree: true }
        );
      },
      { capture: true, once: true }
    );
  });
  await button.click();
  let firstFrame = -1;
  await until(
    async () => {
      firstFrame =
        (await page.evaluate(() => (window as unknown as Timed).__timing?.frame)) ?? -1;
      return firstFrame >= 0 && finished.size === parts.length;
    },
    () =>
      `first frame ${tapped ? 'not shown' : 'never tapped'}, ${finished.size} of ${parts.length} parts read`,
    120_000
  ).catch(async (err: unknown) => {
    throw new Error(
      `${String(err)}: ${JSON.stringify(await page.evaluate(() => (window as unknown as Timed).__timing))}`
    );
  });
  return { firstFrame, downloadEnd: Math.max(...finished.values()) - tapped };
}

/**
 * Tap to first frame on a 3-part video, with production's delays injected:
 * a take of about 12 s recorded on the record screen is stored again by the
 * owner cut into 3 equal parts (the first entry deleted), and the new one is
 * played at phone width. Prints `timing <engine> first-frame=<ms>
 * download-end=<ms> parts=3`. Only with E2E_TIMING set
 * (`npm run e2e:diary:timing`, after `npm run build`).
 */
async function timingRun(engine: Engine): Promise<void> {
  const { context, page, errors } = await openVideoDiary(engine);
  await unlock(page, errors, createButton(page));
  const take = await recordTake(page, 12_000);
  const owner = await ownerKey();
  const recorded = await openedVideo(owner.key, take);
  const written = await writeVideoEntry(context, owner, recorded, 3);
  await deleteEntryAsOwner(context, owner, take.id);

  await page.setViewportSize(PHONE);
  await productionDelays(context);
  await page.goto(`${origin}/`);
  await unlock(page, errors);
  await until(async () => (await videoGroups(page).count()) === 1, 'the 3-part video');
  const tile = videoGroups(page).first();
  if (recorded.poster) await drawn(tile.locator('img'));

  const { firstFrame, downloadEnd } = await timeFirstFrame(page, tile, written.parts);
  console.log(
    `timing ${engine} first-frame=${Math.round(firstFrame)} download-end=${Math.round(downloadEnd)} parts=3`
  );
  if (ASSERT_FIRST_FRAME)
    assert.ok(
      firstFrame <= FIRST_FRAME_TARGET_MS,
      `first frame after ${Math.round(firstFrame)} ms`
    );
  await context.close();
}

for (const engine of ['chrome', 'webkit'] as const)
  test(
    `timing: tap to first frame, ${engine}`,
    {
      skip: !process.env.E2E_TIMING || (engine === 'webkit' && WEBKIT_MISSING),
      timeout: 300_000,
    },
    () => timingRun(engine)
  );

// The stream player (plan step 4): a sealed video plays from its first part,
// scrubs to any part, and keeps its true length whichever engine recorded it.
// Every case plays a take recorded once per engine on the real record screen,
// stored again by the owner from Node cut into 6 equal parts.

const STREAM_PARTS = 6;
const engineName = (engine: Engine) => (engine === 'chrome' ? 'Chrome' : 'WebKit');
const COULD_NOT_OPEN = "(couldn't open this video)";

/** A recorded video as writeVideoEntry stores it again. */
type Recording = Pick<OpenedVideo, 'at' | 'bytes' | 'poster'> & {
  ref: Omit<DiaryVideoRef, 'parts'>;
};

const recordings = new Map<string, Promise<Recording>>();
/** A camera at full HD, the size the recorder asks for from plan step 8 on. */
const HD_1080 = { width: 1920, height: 1080 };

/**
 * A take of about 26 s for the cases that time parts. Chrome's fake camera
 * cuts a keyframe, and so a fragment, every 5 s: in a 12 s take cut into 6
 * parts the first fragment runs into the third part, and the one a seek to
 * 0.9 lands in starts on the boundary of the last two. At 26 s the first
 * fragment ends inside the second part, and the one at 20 s, which a seek to
 * 23.4 s needs, starts inside the fifth.
 */
const LONG_TAKE_MS = 26_000;

/** A take of about `ms` (12 s) recorded on `engine`'s record screen (from `camera`, when given), once per run. */
function recordingIn(
  engine: Engine,
  {
    camera,
    ms = 12_000,
  }: { camera?: { width: number; height: number }; ms?: number } = {}
): Promise<Recording> {
  const key = `${engine} ${camera ? `${camera.width}x${camera.height}` : 'own camera'} ${ms}`;
  let made = recordings.get(key);
  if (!made) {
    made = (async () => {
      const { context, page, errors } = await openVideoDiary(engine, camera);
      try {
        await unlock(page, errors, createButton(page));
        const take = await recordTake(page, ms);
        return await openedVideo((await ownerKey()).key, take);
      } finally {
        await context.close();
      }
    })();
    recordings.set(key, made);
  }
  return made;
}

/** The boxes in `b[from, to)`: their type, where their body starts, where they end. */
function* mp4Boxes(
  b: Buffer,
  from = 0,
  to = b.length
): Generator<[type: string, body: number, end: number]> {
  for (let at = from; at + 8 <= to;) {
    let size = b.readUInt32BE(at);
    let head = 8;
    if (size === 1) {
      size = Number(b.readBigUInt64BE(at + 8));
      head = 16;
    } else if (size === 0) size = to - at;
    if (size < head) throw new Error(`a box of ${size} bytes at ${at}`);
    yield [b.toString('latin1', at + 4, at + 8), at + head, at + size];
    at += size;
  }
}

/**
 * A fragmented MP4 as the system WebKit writes it (measured 2026-12-13 on
 * macOS 26.4, plan "What the recorder really produces"): every fragment's
 * decode time counted from the machine's uptime, about 389 000 s, where
 * Playwright's WebKit build starts at 0. Each `tfdt` moves by `seconds` in
 * its own track's timescale.
 */
function fromUptime(fmp4: Buffer, seconds = 389_000): Buffer {
  const b = Buffer.from(fmp4);
  const scale = new Map<number, number>();
  const inside = (body: number, end: number, type: string) =>
    [...mp4Boxes(b, body, end)].filter(([t]) => t === type);
  for (const [type, body, end] of mp4Boxes(b)) {
    if (type === 'moov')
      for (const [, trak, trakEnd] of inside(body, end, 'trak')) {
        const [[, tkhd]] = inside(trak, trakEnd, 'tkhd');
        const [[, mdia, mdiaEnd]] = inside(trak, trakEnd, 'mdia');
        const [[, mdhd]] = inside(mdia, mdiaEnd, 'mdhd');
        const id = b.readUInt32BE(tkhd + (b[tkhd] === 1 ? 20 : 12));
        scale.set(id, b.readUInt32BE(mdhd + (b[mdhd] === 1 ? 20 : 12)));
      }
    if (type !== 'moof') continue;
    for (const [, traf, trafEnd] of inside(body, end, 'traf')) {
      const [[, tfhd]] = inside(traf, trafEnd, 'tfhd');
      const [[, tfdt]] = inside(traf, trafEnd, 'tfdt');
      const timescale = scale.get(b.readUInt32BE(tfhd + 4));
      assert.ok(timescale, 'a fragment of a track the file does not list');
      const shift = BigInt(seconds) * BigInt(timescale);
      assert.equal(b[tfdt], 1, 'a 32-bit tfdt cannot hold an uptime');
      b.writeBigUInt64BE(b.readBigUInt64BE(tfdt + 4) + shift, tfdt + 4);
    }
  }
  return b;
}

/** A request the page made for one of the video's parts (index `i`), on Node's clock. */
type PartAsked = { i: number; at: number; done: number | null };

/** Every request `page` makes for one of `ids`, from any origin, in order. */
function partsAsked(page: Page, ids: string[]): PartAsked[] {
  const asked: PartAsked[] = [];
  const open = new Map<PageRequest, PartAsked>();
  page.on('request', (req) => {
    const { pathname } = new URL(req.url());
    const i = ids.findIndex((id) => pathname.endsWith(`/${id}`));
    if (i < 0 || req.method() !== 'GET') return;
    const part = { i, at: Date.now(), done: null };
    asked.push(part);
    open.set(req, part);
  });
  page.on('requestfinished', (req) => {
    const part = open.get(req);
    if (part) part.done = Date.now();
  });
  return asked;
}

/** Answers every request in `context` for one of `ids` (from any origin) with `answer(index, route)`. */
async function routeParts(
  context: BrowserContext,
  ids: string[],
  answer: (i: number, route: Route) => Promise<void>
): Promise<void> {
  const index = (url: URL) => ids.findIndex((id) => url.pathname.endsWith(`/${id}`));
  await context.route(
    (url) => index(url) >= 0,
    (route) => answer(index(new URL(route.request().url())), route)
  );
}

/**
 * Lets a part's request through after `ms`. The page may have dropped it
 * meanwhile (a closed player aborts its reads), and then there is nothing
 * left to let through.
 */
const partAfter = (ms: number) => (_: number, route: Route) =>
  sleep(ms)
    .then(() => route.continue())
    .catch(() => {});

type TileWatch = {
  /** The first frame shown: its media time, the length then, and its width. */
  frame: { time: number; duration: number; width: number } | null;
  /** At loadedmetadata, when the controls first show a length: that length and the time. */
  meta: { duration: number; time: number } | null;
  rose: boolean;
  ended: boolean;
  error: string;
};
type Watching = Window & { __e2eTile?: TileWatch; __e2eFrame?(): Promise<void> };
/** Per page, where its one `__e2eFrame` binding reports to: the tile watched last. */
const frameHooks = new WeakMap<Page, { resolve: (at: number) => void }>();

/**
 * Starts watching the video in `tile`, the one there and any that comes: its
 * first frame (a frame callback, else loadeddata), its time rising, its end,
 * a media error. `frame` resolves with Node's clock when the first frame shows.
 */
async function watchTile(page: Page, tile: Locator): Promise<{ frame: Promise<number> }> {
  const { promise, resolve } = Promise.withResolvers<number>();
  let hook = frameHooks.get(page);
  if (!hook) {
    const made = { resolve };
    frameHooks.set(page, (hook = made));
    await page.exposeFunction('__e2eFrame', () => made.resolve(Date.now()));
  }
  hook.resolve = resolve;
  await tile.evaluate((group) => {
    const w = window as unknown as Watching;
    const seen: TileWatch = {
      frame: null,
      meta: null,
      rose: false,
      ended: false,
      error: '',
    };
    w.__e2eTile = seen;
    const armed = new WeakSet<HTMLVideoElement>();
    const arm = (v: HTMLVideoElement) => {
      if (armed.has(v)) return;
      armed.add(v);
      const shown = (time: number) => {
        if (seen.frame) return;
        seen.frame = { time, duration: v.duration, width: v.videoWidth };
        void w.__e2eFrame?.();
      };
      if ('requestVideoFrameCallback' in v)
        v.requestVideoFrameCallback((_, meta) => shown(meta.mediaTime));
      else
        (v as HTMLVideoElement).addEventListener(
          'loadeddata',
          () => shown((v as HTMLVideoElement).currentTime),
          { once: true }
        );
      v.addEventListener(
        'loadedmetadata',
        () => (seen.meta ??= { duration: v.duration, time: v.currentTime })
      );
      v.addEventListener('timeupdate', () => (seen.rose ||= v.currentTime > 0));
      v.addEventListener('ended', () => (seen.ended = true));
      v.addEventListener(
        'error',
        () => (seen.error = `media error ${v.error?.code} ${v.error?.message}`)
      );
    };
    group.querySelectorAll('video').forEach(arm);
    new MutationObserver(() => group.querySelectorAll('video').forEach(arm)).observe(
      group,
      { childList: true, subtree: true }
    );
  });
  return { frame: promise };
}

const tileSeen = (page: Page) =>
  page.evaluate(() => {
    const seen = (window as unknown as Watching).__e2eTile;
    if (!seen) throw new Error('the tile is not watched');
    return seen;
  });

const playButton = (tile: Locator) => tile.getByRole('button', { name: /^play video, / });

type Streamed = {
  context: BrowserContext;
  page: Page;
  errors: string[];
  tile: Locator;
  parts: string[];
  asked: PartAsked[];
  /** Node's clock when the tile's video first shows a frame. */
  frame: Promise<number>;
};

/**
 * An empty diary in `engine` holding `video` alone, stored as `parts` parts
 * by the owner from Node; reloaded and unlocked, its tile watched, nothing
 * tapped yet. `answer` answers each part's request (default: at once).
 */
async function streamDiary(
  engine: Engine,
  video: Recording,
  answer?: (i: number, route: Route) => Promise<void>,
  /** Where each part starts, when not cut into equal parts. */
  starts?: number[]
): Promise<Streamed> {
  const { context, page, errors } = await openVideoDiary(engine);
  await unlock(page, errors, createButton(page));
  const written = await writeVideoEntry(
    context,
    await ownerKey(),
    video,
    starts?.length ?? STREAM_PARTS,
    starts
  );
  if (answer) await routeParts(context, written.parts, answer);
  const asked = partsAsked(page, written.parts);
  await page.goto(`${origin}/`);
  await unlock(page, errors);
  await until(async () => (await videoGroups(page).count()) === 1, 'the video');
  const tile = videoGroups(page).first();
  const { frame } = await watchTile(page, tile);
  return { context, page, errors, tile, parts: written.parts, asked, frame };
}

/** What a stream case saw, for its failure messages. */
async function streamState(s: Streamed): Promise<string> {
  return JSON.stringify({
    seen: await tileSeen(s.page).catch(String),
    asked: s.asked.map((a) => a.i),
    tile: await s.tile.innerText().catch(String),
  });
}

/** Waits for the tile's first frame; Node's clock then. */
async function firstFrame(s: Streamed, ms = 60_000): Promise<number> {
  let shown = false;
  void s.frame.then(() => (shown = true));
  await until(async () => shown, 'no first frame', ms).catch(async (err: unknown) => {
    throw new Error(`${String(err)}: ${await streamState(s)}`);
  });
  return s.frame;
}

/** Plays the tile's video (already tapped) to its end with a picture; what the tile saw. */
async function toTheEnd(s: Streamed, what: string): Promise<TileWatch> {
  let last = '';
  await until(
    async () => {
      const seen = await tileSeen(s.page);
      last = JSON.stringify({ seen, asked: s.asked.map((a) => a.i) });
      return seen.ended || seen.error !== '';
    },
    () => `${what} did not play to its end: ${last}`,
    90_000
  );
  const seen = await tileSeen(s.page);
  assert.equal(seen.error, '', what);
  assert.ok(seen.rose, `${what}: its time never moved`);
  assert.ok(seen.frame && seen.frame.width > 0, `${what}: no picture`);
  return seen;
}

/** Pauses the tile's video, seeks it to `target` s and waits until a frame there shows. */
async function seekShows(s: Streamed, target: number): Promise<void> {
  const v = s.tile.locator('video');
  await v.evaluate((el: HTMLVideoElement, to: number) => {
    el.pause();
    el.currentTime = to;
  }, target);
  let at = '';
  await until(
    async () => {
      const state = await v.evaluate((el: HTMLVideoElement) => ({
        seeking: el.seeking,
        ready: el.readyState,
        time: el.currentTime,
        buffered: Array.from({ length: el.buffered.length }, (_, i) => [
          el.buffered.start(i),
          el.buffered.end(i),
        ]),
      }));
      at = JSON.stringify(state);
      return !state.seeking && state.ready >= 2;
    },
    () => `no frame at ${target} s: ${at}`,
    30_000
  ).catch(async (err: unknown) => {
    throw new Error(`${String(err)}: ${await streamState(s)}`);
  });
  near(await v.evaluate((el: HTMLVideoElement) => el.currentTime), target, 'shown at');
}

/**
 * Every fragment of `bytes` that carries video: where it starts in the file,
 * and its time in seconds from the first one (the moment the player shows).
 */
function videoFragments(bytes: Buffer): { at: number; time: number }[] {
  const init = readInit(bytes);
  assert.ok(init, 'not a fragmented MP4');
  const out: { at: number; time: number }[] = [];
  let base: number | null = null;
  for (let at = fragmentStart(bytes); at >= 0; at = fragmentStart(bytes, at + 8)) {
    const time = fragmentTime(bytes, at, init.video, init.timescale);
    if (time === null) continue;
    base ??= time;
    out.push({ at, time: time - base });
  }
  return out;
}

/** A file read the page saw refused, from the route or the bucket, as the page's errors list it. */
const refusedRead = new RegExp(
  `^\\d{3} GET /(?:api/diary/|${BUCKET}/diary/photos/)|status of \\d{3}`
);

/** Only the refused requests a case provoked are in the page's errors; then the context closes. */
async function streamDone(s: Streamed): Promise<void> {
  assert.deepEqual(
    s.errors.filter((e) => !refusedRead.test(e)),
    []
  );
  await s.context.close();
}

/** Within `slack` s of `seconds`. */
function near(seconds: number, expected: number, what: string, slack = 0.5): void {
  assert.ok(
    Math.abs(seconds - expected) <= slack,
    `${what}: ${seconds} s, expected ${expected} s ± ${slack}`
  );
}

/** The sessionStorage key mediaSourceFaults reads: which fault to make, when set. */
const MSE_FAULT_KEY = 'e2e-mse-fault';
/** Ways Media Source may refuse a file a browser claimed it could play (an iPhone's, untested). */
const MSE_FAULTS = [
  'adding its source buffer throws',
  'its first append is refused',
  'the source never opens',
  'the element errs before the first frame',
] as const;

/**
 * An init script: makes Media Source fail as the sessionStorage key
 * MSE_FAULT_KEY names (one of MSE_FAULTS), checked at each call, so a page
 * without the key is untouched. The whole-file path does not use Media Source.
 */
function mediaSourceFaults(): void {
  const fault = () => sessionStorage.getItem('e2e-mse-fault');
  const add = MediaSource.prototype.addSourceBuffer;
  MediaSource.prototype.addSourceBuffer = function (this: MediaSource, type: string) {
    if (fault() === 'adding its source buffer throws')
      throw new DOMException('e2e', 'NotSupportedError');
    return add.call(this, type);
  };
  const append = SourceBuffer.prototype.appendBuffer;
  let appends = 0;
  SourceBuffer.prototype.appendBuffer = function (
    this: SourceBuffer,
    data: BufferSource
  ) {
    appends++;
    if (fault() === 'its first append is refused' && appends === 1)
      // A media segment before any init segment: the parser refuses it.
      return append.call(this, new Uint8Array([0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x66]));
    append.call(this, data);
    if (fault() === 'the element errs before the first frame' && appends === 1)
      for (const v of document.querySelectorAll('video'))
        if (v.src.startsWith('blob:')) v.dispatchEvent(new Event('error'));
  };
  const listen = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function (
    this: EventTarget,
    ...args: Parameters<EventTarget['addEventListener']>
  ) {
    if (
      args[0] === 'sourceopen' &&
      this instanceof MediaSource &&
      fault() === 'the source never opens'
    )
      return;
    listen.apply(this, args);
  };
  const state = Object.getOwnPropertyDescriptor(MediaSource.prototype, 'readyState')!;
  Object.defineProperty(MediaSource.prototype, 'readyState', {
    ...state,
    get(this: MediaSource) {
      return fault() === 'the source never opens' ? 'closed' : state.get!.call(this);
    },
  });
}

for (const engine of ['chrome', 'webkit'] as const) {
  const skip = engine === 'webkit' && WEBKIT_MISSING;
  const name = engineName(engine);

  test(
    `stream: a 6-part video shows its first frame before its third part has arrived, in ${name}`,
    { skip, timeout: 300_000 },
    async () => {
      const video = await recordingIn(engine, { ms: LONG_TAKE_MS });
      const s = await streamDiary(engine, video, partAfter(1500));
      const tapped = Date.now();
      await playButton(s.tile).click();
      const shown = await firstFrame(s);
      const third = s.asked.find((a) => a.i === 2 && a.done !== null);
      assert.ok(
        !third?.done || shown < third.done,
        `first frame ${shown - tapped} ms after the tap, the third part arrived after ${(third?.done ?? 0) - tapped} ms`
      );
      await streamDone(s);
    }
  );

  test(
    `stream: a 6-part video plays to its end with its picture, at its true length, in ${name}`,
    { skip, timeout: 300_000 },
    async () => {
      const video = await recordingIn(engine);
      const s = await streamDiary(engine, video);
      await playButton(s.tile).click();
      const seen = await toTheEnd(s, 'the 6-part video');
      near(
        seen.meta?.duration ?? NaN,
        video.ref.ms / 1000,
        'its length when first known'
      );
      near(
        seen.frame?.duration ?? NaN,
        video.ref.ms / 1000,
        'its length at the first frame'
      );
      near(
        await s.tile.locator('video').evaluate((v: HTMLVideoElement) => v.duration),
        video.ref.ms / 1000,
        'its length at the end'
      );
      await streamDone(s);
    }
  );

  test(
    `stream: seeking to 0.9 of a 6-part video shows that moment without reading every part, in ${name}`,
    { skip, timeout: 300_000 },
    async () => {
      const video = await recordingIn(engine, { ms: LONG_TAKE_MS });
      const s = await streamDiary(engine, video, partAfter(1500));
      await playButton(s.tile).click();
      await firstFrame(s);
      const duration = await s.tile
        .locator('video')
        .evaluate((el: HTMLVideoElement) => el.duration);
      near(duration, video.ref.ms / 1000, 'its length');
      const target = 0.9 * duration;
      await seekShows(s, target);
      // Long enough for any part read after the seek to show up (each takes 1.5 s).
      await sleep(3000);
      const read = new Set(s.asked.map((a) => a.i));
      assert.ok(
        read.size < STREAM_PARTS,
        `parts read for a seek to ${target} s: ${[...read].sort().join(', ')}`
      );
      await streamDone(s);
    }
  );

  test(
    `stream: a seek just before the first fragment of a part not yet read shows that moment, in ${name}`,
    { skip: WEBKIT_MISSING, timeout: 300_000 },
    async () => {
      // The moment sought is 0.15 s before a fragment F, late enough that
      // the player's guess by length is the last part; the last part starts
      // 16 bytes before F (inside the fragment before it), so its first
      // fragment is F, which starts just after the moment but close enough
      // to pass for joined to it. The moment itself is in the part before.
      // WebKit's short fragments give such an F.
      const video = await recordingIn('webkit');
      const late = ((STREAM_PARTS - 1) / STREAM_PARTS) * (video.ref.ms / 1000);
      const f = videoFragments(video.bytes).find((x) => x.time - 0.15 >= late + 0.05);
      assert.ok(f, `no fragment starts after ${late} s`);
      const head = f.at - 16;
      const size = Math.ceil(head / (STREAM_PARTS - 1));
      const starts = [
        ...Array.from({ length: STREAM_PARTS - 1 }, (_, i) => i * size),
        head,
      ];
      const s = await streamDiary(engine, video, partAfter(1500), starts);
      await playButton(s.tile).click();
      await firstFrame(s);
      await seekShows(s, f.time - 0.15);
      await streamDone(s);
    }
  );

  test(
    `stream: a part answering 503 is tried three times, then "couldn't open this video" and try again plays it, in ${name}`,
    { skip, timeout: 300_000 },
    async () => {
      const video = await recordingIn(engine);
      let failing = true;
      const s = await streamDiary(engine, video, (i, route) =>
        i === 3 && failing ? refuseRead(route, 503) : partAfter(300)(i, route)
      );
      await playButton(s.tile).click();
      await s.tile
        .getByText(COULD_NOT_OPEN, { exact: true })
        .waitFor({ timeout: 60_000 })
        .catch(async (err: unknown) => {
          throw new Error(`no failed tile: ${await streamState(s)}`, { cause: err });
        });
      const seen = await tileSeen(s.page);
      assert.ok(seen.rose, `it failed before playing: ${await streamState(s)}`);
      assert.ok(
        s.asked.filter((a) => a.i === 3).length >= 3,
        `the failing part was asked for ${s.asked.filter((a) => a.i === 3).length} times`
      );
      failing = false;
      await s.page.evaluate(() => {
        const w = window as unknown as Watching;
        if (w.__e2eTile) Object.assign(w.__e2eTile, { ended: false, error: '' });
      });
      await s.tile.getByRole('button', { name: 'try again' }).click();
      await toTheEnd(s, 'the video after try again');
      await streamDone(s);
    }
  );

  test(
    `stream: a part answering 404 ends in "couldn't open this video", in ${name}`,
    { skip, timeout: 300_000 },
    async () => {
      const video = await recordingIn(engine);
      const s = await streamDiary(engine, video, (i, route) =>
        i === 2 ? refuseRead(route, 404) : partAfter(300)(i, route)
      );
      await playButton(s.tile).click();
      await s.tile
        .getByText(COULD_NOT_OPEN, { exact: true })
        .waitFor({ timeout: 60_000 });
      await s.tile.getByRole('button', { name: 'try again' }).waitFor();
      await streamDone(s);
    }
  );

  for (const how of ['the session revoked', 'lock'] as const)
    test(
      `stream: ${how} mid-play shows the unlock, takes the source away and reads no more parts, in ${name}`,
      { skip, timeout: 300_000 },
      async () => {
        const video = await recordingIn(engine);
        const s = await streamDiary(engine, video, partAfter(1500));
        await playButton(s.tile).click();
        await firstFrame(s);
        const el = await s.tile.locator('video').elementHandle();
        assert.ok(el);
        if (how === 'lock')
          await s.page.getByRole('button', { name: 'lock', exact: true }).click();
        // Ends every session (lib/webauthn/store.ts, revokeSessions). The
        // parts are read from the bucket through links that work for 5
        // minutes (FILE_LINK_SEC), so the playing tile asks the server
        // whether the session still holds every 30 s, moved forward here on
        // the page's clock.
        else {
          await local.raw.send(['INCR', 'ks:session:epoch']);
          await s.page.clock.fastForward('00:30');
        }
        await unlockButton(s.page)
          .waitFor({ timeout: 30_000 })
          .catch(async (err: unknown) => {
            throw new Error(`no unlock: ${await streamState(s)}`, { cause: err });
          });
        const locked = Date.now();
        assert.deepEqual(
          await el.evaluate((v: HTMLVideoElement) => ({
            src: v.getAttribute('src'),
            paused: v.paused,
          })),
          { src: null, paused: true }
        );
        await sleep(3000);
        assert.deepEqual(
          s.asked.filter((a) => a.at > locked).map((a) => a.i),
          [],
          'parts read after the lock'
        );
        await streamDone(s);
      }
    );

  test(
    `stream: a WebM and a single-part plain MP4 still play through the whole-file path, in ${name}`,
    { skip, timeout: 300_000 },
    async (t) => {
      const video = await recordingIn(engine);
      const webm = (await audioFixtures()).webmVideo.bytes;
      const plain = plainMp4(video.bytes);
      if (AVCONVERT_MISSING) t.diagnostic(AVCONVERT_MISSING);
      const { context, page, errors } = await openVideoDiary(engine);
      await unlock(page, errors, createButton(page));
      const owner = await ownerKey();
      const files: [string, Buffer, DiaryVideoRef['t'], number][] = [
        ['the WebM', Buffer.from(webm), 'video/webm', Date.now() - 60_000],
      ];
      if (plain) files.push(['the plain MP4', plain, 'video/mp4', Date.now() - 180_000]);
      const asked = new Map<string, PartAsked[]>();
      for (const [what, bytes, type, at] of files) {
        const { parts } = await writeVideoEntry(
          context,
          owner,
          { at, bytes, poster: null, ref: { t: type, ms: 0, w: 0, h: 0 } },
          1
        );
        asked.set(what, partsAsked(page, parts));
      }
      await page.goto(`${origin}/`);
      await unlock(page, errors);
      await until(
        async () => (await videoGroups(page).count()) === files.length,
        'the single-part videos'
      );
      for (const [what, , , at] of files) {
        const tile = page.getByRole('group', {
          name: `video, ${formatTime(at, ZONE)} entry`,
          exact: true,
        });
        await tile.waitFor();
        const s: Streamed = {
          context,
          page,
          errors,
          tile,
          parts: [],
          asked: [],
          frame: (await watchTile(page, tile)).frame,
        };
        await playButton(tile).click();
        await toTheEnd(s, what);
        assert.ok(
          Number.isFinite(
            await tile.locator('video').evaluate((v: HTMLVideoElement) => v.duration)
          ),
          `${what} never learned its length`
        );
        // A plain MP4 is tried as a stream first: the part read for that is
        // the one played, not read a second time.
        assert.equal(asked.get(what)?.length, 1, `${what} was read more than once`);
      }
      await streamDone({ context, errors } as Streamed);
    }
  );

  test(
    `agent video: a phone MP4 and a WebM sent in pieces through the link show in their own shape and play to the end, in ${name}`,
    { skip, timeout: 300_000 },
    async (t) => {
      const take = await recordingIn(engine, { camera: { width: 720, height: 1280 } });
      const webm = Buffer.from((await audioFixtures()).webmVideo.bytes);
      const plain = plainMp4(take.bytes);
      if (AVCONVERT_MISSING) t.diagnostic(AVCONVERT_MISSING);
      const { context, page, errors } = await openVideoDiary(engine);
      await page.setViewportSize(PHONE);
      await unlock(page, errors, createButton(page));
      const link = await connectAgent(page);
      const agent = mcpClient(link);
      await agent.initialize();
      const { key } = await ownerKey();

      /** Uploads `bytes` as `count` consecutive slices, in order; their ids. */
      const sendPieces = async (bytes: Buffer, count: number): Promise<string[]> => {
        const size = Math.ceil(bytes.length / count);
        const ids: string[] = [];
        for (let at = 0; at < bytes.length; at += size) {
          const res = await fetch(`${link}/video`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: new Uint8Array(bytes.subarray(at, at + size)),
          });
          const text = await res.text();
          assert.equal(res.status, 201, text);
          const body: { video?: string } = JSON.parse(text);
          assert.match(body.video ?? '', /^[A-Za-z0-9_-]{16}$/);
          ids.push(String(body.video));
        }
        assert.equal(ids.length, count);
        return ids;
      };
      /** Saves `bytes` as the agent's entry at `at`; its pieces and its video as the page reads it. */
      const sendVideo = async (
        bytes: Buffer,
        count: number,
        at: number,
        text?: string
      ) => {
        const parts = await sendPieces(bytes, count);
        const id = await saveEntry(agent, {
          ...(text ? { text } : {}),
          video: [{ upload: parts }],
          at: isoIn(at, ZONE).slice(0, 19),
        });
        const [ref] = (await openedEntry(key, id)).video ?? [];
        assert.ok(ref, `entry ${id} lists no video`);
        assert.deepEqual(ref.parts, parts);
        assert.ok(
          (await storedVideo(key, parts)).equals(bytes),
          'the stored video differs from the file sent'
        );
        return ref;
      };

      const wideAt = Date.now() - 60_000;
      const wide = await sendVideo(webm, 2, wideAt, 'a wide one, with words');
      assert.deepEqual([wide.t, wide.w, wide.h], ['video/webm', 64, 48]);
      const sent = [{ what: 'the WebM', at: wideAt, ref: wide }];
      if (plain) {
        const tallAt = Date.now() - 180_000;
        const tall = await sendVideo(plain, 3, tallAt);
        assert.deepEqual([tall.t, tall.w, tall.h], ['video/mp4', take.ref.w, take.ref.h]);
        assert.ok(tall.h > tall.w, `${tall.w} × ${tall.h} is not upright`);
        near(tall.ms / 1000, take.ref.ms / 1000, "the MP4's length", 1.5);
        sent.push({ what: 'the MP4', at: tallAt, ref: tall });
      }

      const [notVideo] = await sendPieces(Buffer.from('not a video'), 1);
      const object = `${BUCKET}/diary/photos/${notVideo}`;
      assert.ok(bucket.objects.has(object), 'the piece was not stored');
      const refused = await agent.post({
        id: 99,
        method: 'tools/call',
        params: { name: 'add_entry', arguments: { video: [{ upload: [notVideo] }] } },
      });
      const { result } = (await refused.json()) as { result: ToolResult };
      assert.equal(result.isError, true);
      assert.match(
        result.content?.[0]?.text ?? '',
        /not a video the diary can play .*Nothing was saved\./
      );
      assert.equal(bucket.objects.has(object), false, 'the refused piece was kept');

      await page.goto(`${origin}/`);
      await unlock(page, errors);
      await until(
        async () => (await videoGroups(page).count()) === sent.length,
        "the agent's videos"
      );
      for (const { what, at, ref } of sent) {
        const tile = page.getByRole('group', {
          name: `video, ${formatTime(at, ZONE)} entry`,
          exact: true,
        });
        await tile.waitFor();
        assert.equal(await tile.locator('img').count(), 0, `${what} shows a first frame`);
        // A WebM recorded live may carry no length: its tile then shows none.
        assert.deepEqual(
          await tile.getByText(/^\d+:\d\d$/).allInnerTexts(),
          ref.ms > 0 ? [clock(ref.ms / 1000)] : [],
          `${what}'s length`
        );
        const box = await tile.boundingBox();
        assert.ok(box, `${what} is not on screen`);
        const shape = box.width / box.height / (ref.w / ref.h);
        assert.ok(
          Math.abs(shape - 1) < 0.02,
          `${what}, ${ref.w} × ${ref.h}, has a tile of ${box.width} × ${box.height}`
        );
        const isTall = ref.t === 'video/mp4';
        await entryShot(
          page,
          isTall ? tile : page.getByRole('listitem').filter({ has: tile }),
          `agent-upload-${engine}-${isTall ? 'tall' : 'wide-with-text'}`
        );
        // One piece after another, so that the MP4 is seen opening.
        if (isTall)
          await routeParts(context, ref.parts, (i, route) =>
            partAfter(1500 * (i + 1))(i, route)
          );
        const s: Streamed = {
          context,
          page,
          errors,
          tile,
          parts: ref.parts,
          asked: partsAsked(page, ref.parts),
          frame: (await watchTile(page, tile)).frame,
        };
        await playButton(tile).click();
        if (isTall) {
          await tile.getByRole('status', { name: /, \d+%$/ }).waitFor();
          await entryShot(page, tile, `agent-upload-${engine}-opening`);
          await firstFrame(s);
          await entryShot(page, tile, `agent-upload-${engine}-playing`);
        }
        await toTheEnd(s, what);
        assert.ok(
          Number.isFinite(
            await tile.locator('video').evaluate((v: HTMLVideoElement) => v.duration)
          ),
          `${what} never learned its length`
        );
      }
      assert.deepEqual(errors, []);
      await context.close();
    }
  );

  for (const fault of MSE_FAULTS)
    test(
      `stream: when ${fault}, the whole-file path plays the video, each part read once, in ${name}`,
      { skip, timeout: 300_000 },
      async () => {
        const video = await recordingIn(engine);
        const s = await streamDiary(engine, video);
        await s.context.addInitScript(mediaSourceFaults);
        // Nothing of the first load left in flight: WebKit logs a read the
        // reload cuts off as a failed fetch.
        await s.page.waitForLoadState('networkidle');
        await s.page.evaluate(([k, v]) => sessionStorage.setItem(k, v), [
          MSE_FAULT_KEY,
          fault,
        ] as const);
        await s.page.reload();
        await unlock(s.page, s.errors);
        const tile = videoGroups(s.page).first();
        const asked = partsAsked(s.page, s.parts);
        const played = {
          ...s,
          tile,
          asked,
          frame: (await watchTile(s.page, tile)).frame,
        };
        await playButton(tile).click();
        const failed = tile.getByText(COULD_NOT_OPEN, { exact: true });
        await until(
          async () => (await tileSeen(s.page)).ended || (await failed.isVisible()),
          'neither played nor failed',
          30_000
        ).catch(async (err: unknown) => {
          throw new Error(`${String(err)}: ${await streamState(played)}`);
        });
        assert.ok(!(await failed.isVisible()), `it failed: ${await streamState(played)}`);
        // The fault's own error event (no MediaError behind it) is not the Blob's.
        await s.page.evaluate(() => {
          const seen = (window as unknown as Watching).__e2eTile;
          if (seen?.error === 'media error undefined undefined') seen.error = '';
        });
        await toTheEnd(played, `the video when ${fault}`);
        assert.deepEqual(
          asked.map((a) => a.i).sort(),
          s.parts.map((_, i) => i),
          'each part read once'
        );
        await streamDone(played);
      }
    );

  test(
    `stream: played to its end, sought back into a stretch it skipped and dragged to the very end, it ends again, in ${name}`,
    { skip, timeout: 300_000 },
    async () => {
      const video = await recordingIn(engine, { ms: LONG_TAKE_MS });
      const s = await streamDiary(engine, video, partAfter(1500));
      await playButton(s.tile).click();
      await firstFrame(s);
      const v = s.tile.locator('video');
      const duration = await v.evaluate((el: HTMLVideoElement) => el.duration);
      await seekShows(s, 0.9 * duration);
      const ended = async (what: string) => {
        await until(async () => (await tileSeen(s.page)).ended, what, 20_000).catch(
          async (err: unknown) => {
            const at = await v.evaluate((el: HTMLVideoElement) => ({
              time: el.currentTime,
              duration: el.duration,
              ready: el.readyState,
              buffered: Array.from({ length: el.buffered.length }, (_, i) => [
                el.buffered.start(i),
                el.buffered.end(i),
              ]),
            }));
            throw new Error(
              `${String(err)} ${JSON.stringify(at)}: ${await streamState(s)}`
            );
          }
        );
        await s.page.evaluate(() => {
          const w = window as unknown as Watching;
          if (w.__e2eTile) w.__e2eTile.ended = false;
        });
      };
      await v.evaluate((el: HTMLVideoElement) => void el.play());
      await ended('it did not play to its end after the seek');
      const back = 0.5 * duration;
      assert.ok(
        await v.evaluate(
          (el: HTMLVideoElement, at: number) =>
            !Array.from({ length: el.buffered.length }, (_, i) => i).some(
              (i) => el.buffered.start(i) <= at && at < el.buffered.end(i)
            ),
          back
        ),
        `${back} s was buffered before the seek back: ${await streamState(s)}`
      );
      await seekShows(s, back);
      // Playing first: play() on an element that has ended starts it over.
      await v.evaluate((el: HTMLVideoElement) => {
        void el.play();
        el.currentTime = el.duration;
      });
      await ended('dragged to the very end, it did not end');
      await streamDone(s);
    }
  );

  // A WebKit take's first range starts about 20 ms in. Seeking there before
  // the first frame showed, with the tap's play() still pending, left WebKit
  // "playing" with its clock stopped (readyState 4, all of it buffered, time
  // never moving) in 8 of 20 and 2 of 10 starts on 2026-12-13; with the bug,
  // ten starts in a row all move about once in a hundred runs.
  test(
    `stream: a WebKit take starts moving on each of ten taps, in ${name}`,
    { skip: WEBKIT_MISSING, timeout: 300_000 },
    async () => {
      const s = await streamDiary(
        engine,
        await recordingIn('webkit'),
        partAfter(500),
        [0]
      );
      const video = s.tile.locator('video');
      for (let tap = 1; tap <= 10; tap++) {
        if (tap > 1) {
          await s.page.reload();
          await unlock(s.page, s.errors);
        }
        await playButton(s.tile).click();
        let state = '';
        await until(
          async () => {
            const now = await video.evaluate((el: HTMLVideoElement) => ({
              time: el.currentTime,
              paused: el.paused,
              ready: el.readyState,
              buffered: Array.from({ length: el.buffered.length }, (_, i) => [
                el.buffered.start(i),
                el.buffered.end(i),
              ]),
            }));
            state = JSON.stringify(now);
            return now.time > 1;
          },
          () => `tap ${tap}: the video never moved past 1 s: ${state}`,
          15_000
        );
      }
      await streamDone(s);
    }
  );
}

// The wrong length, both ways, as measured on 2026-12-13: a file the system
// WebKit recorded (its times counted from the machine's uptime) showed in
// Chrome as 389 069 s long, starting at 389 057 s; a 1080p H.264 High file
// Chrome recorded did not open in WebKit at all, or over ranges as 3.6 to 4 s.
const crossings = [
  {
    from: 'webkit',
    to: 'chrome',
    what: 'with its times from the uptime, as the system WebKit writes them',
    video: async () => {
      const take = await recordingIn('webkit');
      return { ...take, bytes: fromUptime(take.bytes) };
    },
  },
  {
    from: 'chrome',
    to: 'webkit',
    what: 'at 1080p',
    video: async () => {
      const take = await recordingIn('chrome', { camera: HD_1080 });
      assert.equal(`${take.ref.w}x${take.ref.h}`, '1920x1080');
      return take;
    },
  },
] as const;

for (const { from, to, what, video: made } of crossings)
  test(
    `stream: a video recorded in ${engineName(from)} ${what} plays in ${engineName(to)} at its true length, from its start`,
    { skip: WEBKIT_MISSING, timeout: 300_000 },
    async () => {
      const video = await made();
      const s = await streamDiary(to, video);
      await playButton(s.tile).click();
      await firstFrame(s);
      const { frame, meta } = await tileSeen(s.page);
      assert.ok(frame && meta);
      // From the moment the controls show a length, and at the first frame.
      near(meta.duration, video.ref.ms / 1000, 'its length when first known');
      near(frame.duration, video.ref.ms / 1000, 'its length at the first frame');
      assert.ok(meta.time < 1, `it is placed at ${meta.time} s`);
      assert.ok(frame.time < 1, `it starts at ${frame.time} s`);
      await toTheEnd(s, `the ${engineName(from)} recording`);
      await streamDone(s);
    }
  );

// Direct reads (plan step 5): the page reads sealed files straight from the
// bucket through read links the server signs, from each file's own route
// when the bucket refuses a link, and asks for fresh links after a lock.

const PHOTO_AND_TONE = 'a photo and a tone';

for (const engine of ['chrome', 'webkit'] as const)
  test(
    `direct reads: photos, audio and video come from the bucket, from their routes when it refuses the links, and a lock forgets the links, in ${engineName(engine)}`,
    { skip: engine === 'webkit' && WEBKIT_MISSING, timeout: 300_000 },
    async () => {
      const video = await recordingIn(engine);
      const { context, page, errors } = await openVideoDiary(engine);
      try {
        await unlock(page, errors, createButton(page));
        const link = await connectAgent(page);
        const agent = mcpClient(link);
        await agent.initialize();
        const sent = await fetch(`${link}/photos`, {
          method: 'POST',
          headers: { 'Content-Type': 'image/jpeg' },
          body: new Uint8Array(await makePhoto()),
        });
        assert.equal(sent.status, 201);
        const photo = ((await sent.json()) as { photo: string }).photo;
        const audio = await uploadAudio(
          link,
          audioFile('tone.wav', wav({ seconds: 5 }), 'audio/wav', 'audio/wav')
        );
        await saveEntry(agent, {
          text: PHOTO_AND_TONE,
          photos: [{ upload: photo }],
          audio: [{ upload: audio }],
        });
        const { parts } = await writeVideoEntry(context, await ownerKey(), video, 3);

        const seen: URL[] = [];
        page.on('request', (req) => seen.push(new URL(req.url())));
        const bucketOrigin = new URL(bucket.url).origin;
        const viaRoute = () =>
          seen
            .filter(
              (u) =>
                u.origin === origin &&
                /^\/api\/diary\/(?:photos|audio|video)\//.test(u.pathname)
            )
            .map((u) => u.pathname);
        const fromBucket = () =>
          seen.filter((u) => u.origin === bucketOrigin).map((u) => u.pathname);
        const linksAsked = (id: string) =>
          seen.some(
            (u) =>
              u.origin === origin &&
              u.pathname === '/api/diary/files' &&
              (u.searchParams.get('ids') ?? '').split(',').includes(id)
          );
        /** Unlocks; then the photo is drawn, the tone plays and the video shows a frame. */
        const showsAll = async () => {
          await unlock(page, errors);
          const row = page.getByRole('listitem').filter({ hasText: PHOTO_AND_TONE });
          await drawn(
            row.getByRole('button', { name: /^open photo 1 of 1, / }).locator('img')
          );
          const label = await row.locator('time').innerText();
          await startPlaying(
            player(
              row.getByRole('group', { name: `audio, ${label} entry`, exact: true }),
              `audio 1 of 1, ${label} entry`
            )
          );
          const tile = videoGroups(page).first();
          const { frame } = await watchTile(page, tile);
          await playButton(tile).click();
          await firstFrame({ context, page, errors, tile, parts, asked: [], frame });
        };
        const lock = async () => {
          await page.getByRole('button', { name: 'lock', exact: true }).click();
          await unlockButton(page).waitFor();
          seen.length = 0;
        };

        // 1. Every file straight from the bucket: none through its route.
        await page.goto(`${origin}/`);
        seen.length = 0;
        await showsAll();
        assert.deepEqual(viaRoute(), []);
        for (const id of [photo, audio, parts[0]])
          assert.ok(
            fromBucket().includes(`/${BUCKET}/diary/photos/${id}`),
            `${id} was not read from the bucket: ${fromBucket().join(' ')}`
          );

        // 2. A lock forgets the links: the next unlock asks for them again.
        await lock();
        await showsAll();
        assert.ok(linksAsked(photo), 'no read links asked for after the unlock');
        assert.ok(linksAsked(parts[0]), "no read link asked for the video's parts");
        assert.deepEqual(viaRoute(), []);

        // 3. The bucket refusing the links: every file through its route.
        await lock();
        bucket.linksFail = true;
        await showsAll();
        for (const path of [
          `/api/diary/photos/${photo}`,
          `/api/diary/audio/${audio}`,
          `/api/diary/video/${parts[0]}`,
        ])
          assert.ok(
            viaRoute().includes(path),
            `${path} was not read: ${viaRoute().join(' ')}`
          );
        assert.ok(
          fromBucket().includes(`/${BUCKET}/diary/photos/${photo}`),
          'the photo was not tried from the bucket first'
        );
        assert.deepEqual(
          errors.filter((e) => !refusedRead.test(e)),
          []
        );
      } finally {
        bucket.linksFail = false;
        await context.close();
      }
    }
  );

// Direct uploads (plan step 7): the record screen asks the server for an
// upload slot per file (a small JSON request) and writes the sealed bytes
// straight to the bucket through the slot's signed link; when the bucket
// refuses that link the slot is dropped and the rest of the save goes
// through PUT /api/diary/files/<id> as before.

/** A request the page made to the diary's file routes or the bucket. */
type FileRequest = {
  method: string;
  origin: string;
  path: string;
  signed: boolean;
  type: string;
  body: Buffer | null;
  url: string;
  headers: Record<string, string>;
};

/** Every request `page` makes to `/api/diary/files/<id>` or to the bucket, in order. */
function fileRequests(page: Page): FileRequest[] {
  const seen: FileRequest[] = [];
  const bucketOrigin = new URL(bucket.url).origin;
  page.on('request', (req) => {
    const url = new URL(req.url());
    if (
      !(url.origin === origin && url.pathname.startsWith('/api/diary/files/')) &&
      url.origin !== bucketOrigin
    )
      return;
    seen.push({
      method: req.method(),
      origin: url.origin,
      path: url.pathname,
      signed: url.searchParams.has('X-Amz-Signature'),
      type: req.headers()['content-type'] ?? '',
      body: req.postDataBuffer(),
      url: req.url(),
      headers: req.headers(),
    });
  });
  return seen;
}

/** Every object under the diary's files in the bucket is sealed: no MP4, WebM or JPEG shows through. */
function bucketHoldsCiphertext(): void {
  for (const [key, body] of bucket.objects) {
    if (!key.startsWith(`${BUCKET}/diary/photos/`)) continue;
    for (const plain of ['ftyp', 'moof', 'mdat', 'webm'])
      assert.ok(!body.includes(plain), `${key} holds ${plain}`);
    assert.ok(
      !body.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])),
      `${key} is a JPEG`
    );
  }
}

for (const engine of ['chrome', 'webkit'] as const)
  test(
    `direct uploads: a recording goes to the bucket through upload slots, and through the server when the bucket refuses them, in ${engineName(engine)}`,
    { skip: engine === 'webkit' && WEBKIT_MISSING, timeout: 300_000 },
    async () => {
      const { context, page, errors } = await openVideoDiary(engine);
      try {
        await unlock(page, errors, createButton(page));
        const bucketOrigin = new URL(bucket.url).origin;
        const objectPath = (id: string) => `/${BUCKET}/diary/photos/${id}`;
        const sent = fileRequests(page);

        // 1. Slots: the server gets JSON only, every file goes straight to the bucket.
        const take = await recordTake(page, 3000);
        const { key } = await ownerKey();
        const video = await openedVideo(key, take);
        assert.ok(video.ref.poster, 'the take has no first frame');
        const files = [...video.ref.parts, video.ref.poster.id];
        const toServer = sent.filter((r) => r.origin === origin);
        assert.deepEqual(
          toServer.map((r) => `${r.method} ${r.type}`),
          files.map(() => 'POST application/json'),
          'requests to /api/diary/files/ other than a slot each'
        );
        for (const r of toServer) {
          const asked = JSON.parse(String(r.body)) as Record<string, unknown>;
          assert.equal(
            typeof asked.b,
            'number',
            `a slot asked without a size: ${String(r.body)}`
          );
          assert.ok(
            String(r.body).length < 200,
            `a slot request of ${r.body?.length} bytes`
          );
        }
        const puts = sent.filter((r) => r.origin === bucketOrigin && r.method === 'PUT');
        assert.deepEqual(
          puts.map((r) => [r.path, r.signed]),
          files.map((id) => [objectPath(id), true]),
          'the files were not written to the bucket through their slots, in order'
        );
        for (const [i, id] of files.entries())
          assert.deepEqual(
            puts[i].body,
            bucket.objects.get(`${BUCKET}/diary/photos/${id}`),
            `${id} is stored differently from what was sent`
          );
        assert.ok(
          video.bytes.equals(await recordedBytes(page)),
          'the stored video differs from what was recorded'
        );
        bucketHoldsCiphertext();
        // The slot signs the length and that the key is new: once used, the
        // same link writes neither the same bytes again nor one byte more.
        const used = puts[0];
        assert.ok(used.body);
        const again = (body: Buffer) =>
          fetch(used.url, {
            method: 'PUT',
            headers: {
              'Content-Type': used.headers['content-type'],
              'If-None-Match': used.headers['if-none-match'],
            },
            body: new Uint8Array(body),
          }).then((res) => res.status);
        assert.equal(await again(used.body), 412);
        assert.equal(await again(Buffer.concat([used.body, Buffer.from([0])])), 403);

        // 2. The bucket refusing slots: the first slot is dropped, and every
        // file of the save goes through the server's PUT.
        bucket.slotsFail = true;
        sent.length = 0;
        await page.evaluate(() => ((window as unknown as Recorded).__recorded = []));
        const viaServer = await openedVideo(key, await recordTake(page, 3000));
        assert.ok(viaServer.ref.poster, 'the take has no first frame');
        // The timeline's reads (the first take's poster) are not the save's.
        const writes = sent.filter((r) => r.method !== 'GET');
        const refused = writes[1];
        assert.deepEqual(
          writes.slice(0, 3).map((r) => [r.origin, r.method, r.signed]),
          [
            [origin, 'POST', false],
            [bucketOrigin, 'PUT', true],
            [origin, 'DELETE', false],
          ],
          'a refused slot is not dropped first'
        );
        const legacy = writes.slice(3);
        assert.deepEqual(
          legacy.map((r) => `${r.origin} ${r.method} ${r.type}`),
          [...viaServer.ref.parts, viaServer.ref.poster.id].map(
            () => `${origin} PUT application/octet-stream`
          ),
          'after the refusal, files did not go through the server'
        );
        assert.deepEqual(
          legacy.map((r) => r.path),
          [...viaServer.ref.parts, viaServer.ref.poster.id].map(
            (id) => `/api/diary/files/${id}`
          )
        );
        const dropped = refused.path.split('/').pop() ?? '';
        assert.equal(bucket.objects.has(`${BUCKET}/diary/photos/${dropped}`), false);
        // Its link may still write, so the dropped slot stays pending and
        // counted until the purge of expired uploads deletes it.
        assert.equal(
          (await fileRecords())[dropped]?.e,
          null,
          'the refused slot was forgotten while its link still works'
        );
        assert.deepEqual(
          await local.raw.send(['ZRANGE', 'diary:photo-pending', '0', '-1']),
          [dropped]
        );
        assert.ok(
          viaServer.bytes.equals(await recordedBytes(page)),
          'the video stored through the server differs from what was recorded'
        );
        bucketHoldsCiphertext();
        // The refused slot, as the page's errors list it.
        assert.deepEqual(
          errors.filter((e) => !/^403 PUT \/|status of 403/.test(e)),
          []
        );
      } finally {
        bucket.slotsFail = false;
        await context.close();
      }
    }
  );

// Recording quality (plan step 8): 1080p HEVC or H.264 High where the
// browser records and plays it; a type that records nothing is dropped for
// the next.

/** The page's usable recorder types for a camera of `pixels` (as recorder.tsx asks), best first. */
function usableInPage(page: Page, pixels: number): Promise<string[]> {
  return page.evaluate(
    ({ types, pixels }) =>
      types
        .filter(
          (t) =>
            t.maxPixels >= pixels &&
            MediaRecorder.isTypeSupported(t.mime) &&
            document.createElement('video').canPlayType(t.plays) !== ''
        )
        .map((t) => t.mime),
    {
      types: RECORDER_TYPES.map(({ mime, plays, maxPixels }) => ({
        mime,
        plays,
        // Infinity does not cross into the page.
        maxPixels: Math.min(maxPixels, Number.MAX_SAFE_INTEGER),
      })),
      pixels,
    }
  );
}

/** The video codec a fragmented MP4 names, e.g. `hvc1.1.6.L120.B0` or `avc1.640028`; null when not one. */
function videoCodec(bytes: Buffer): string | null {
  const mime = readInit(bytes)?.mime;
  return mime ? (/codecs="([^,"]+)/.exec(mime)?.[1] ?? null) : null;
}

/** The codec a MediaRecorder type names first, e.g. `hvc1.1.6.L120.B0`. */
const codecOf = (mime: string) => /codecs=([^,]+)/.exec(mime)?.[1] ?? mime;

for (const engine of ['chrome', 'webkit'] as const)
  test(
    `recording: a take is 1080p HEVC or H.264 at level 4.0 (High in Chrome), not empty, and plays through the stream player, in ${engineName(engine)}`,
    { skip: engine === 'webkit' && WEBKIT_MISSING, timeout: 300_000 },
    async () => {
      // Chrome's own fake camera, asked for 1080p by the page; WebKit's stand-in at 1080p.
      const { context, page, errors } = await openVideoDiary(
        engine,
        engine === 'webkit' ? HD_1080 : undefined
      );
      try {
        await unlock(page, errors, createButton(page));
        const take = await recordTake(page, 4000);
        const video = await openedVideo((await ownerKey()).key, take);
        assert.equal(`${video.ref.w}x${video.ref.h}`, '1920x1080');
        assert.ok(
          video.bytes.length > 100_000,
          `the take is ${video.bytes.length} bytes`
        );
        const codec = videoCodec(video.bytes);
        // WebKit writes Constrained Baseline for any avc1 string, at its level.
        assert.match(
          codec ?? '',
          engine === 'chrome' ? /^(hvc1\.|avc1\.64..28$)/ : /^(hvc1\.|avc1\.....28$)/,
          `recorded ${codec}`
        );
        assert.equal(
          codecOf((await usableInPage(page, 1920 * 1080))[0]).slice(0, 4),
          codec?.slice(0, 4),
          'not recorded with the first usable type'
        );

        // Played through MediaSource, never a whole-file Blob.
        await page.evaluate(() => {
          const w = window as unknown as Window & { __sources: string[] };
          w.__sources = [];
          const make = URL.createObjectURL.bind(URL);
          URL.createObjectURL = (o: Blob | MediaSource) => {
            w.__sources.push(o instanceof Blob ? `Blob ${o.type}` : o.constructor.name);
            return make(o);
          };
        });
        const tile = videoGroups(page).first();
        const s: Streamed = {
          context,
          page,
          errors,
          tile,
          parts: video.ref.parts,
          asked: [],
          frame: (await watchTile(page, tile)).frame,
        };
        await playButton(tile).click();
        const seen = await toTheEnd(s, 'the 1080p take');
        assert.equal(seen.frame?.width, 1920);
        const sources = await page.evaluate(
          () => (window as unknown as Window & { __sources: string[] }).__sources
        );
        assert.ok(
          sources.some((s) => /MediaSource$/.test(s)) &&
            !sources.some((s) => s.startsWith('Blob video/')),
          `played from ${sources.join(', ')}`
        );
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    }
  );

for (const engine of ['chrome', 'webkit'] as const) {
  test(
    `recording: a type that records nothing is dropped for the next, which saves the take, in ${engineName(engine)}`,
    { skip: engine === 'webkit' && WEBKIT_MISSING, timeout: 300_000 },
    async (t) => {
      const { context, page, errors } = await openVideoDiary(engine, undefined, 'first');
      try {
        await unlock(page, errors, createButton(page));
        await page.getByRole('button', { name: 'record', exact: true }).click();
        await stopButton(page).waitFor({ timeout: 15_000 });
        await previewLive(page);
        const { w, h } = await page
          .locator('video')
          .first()
          .evaluate((v: HTMLVideoElement) => ({ w: v.videoWidth, h: v.videoHeight }));
        const usable = await usableInPage(page, w * h);
        if (usable.length < 2) {
          t.skip(`${engineName(engine)} records only ${usable.join(', ')}`);
          return;
        }
        // The first type's 3 s of nothing, then 3 s of the second.
        await sleep(6000);
        await stopButton(page).click();
        await page.waitForURL(`${origin}/`, { timeout: 60_000 });
        assert.deepEqual(
          await page.evaluate(() => (window as unknown as Made).__made),
          usable.slice(0, 2)
        );
        assert.equal(await local.raw.send(['ZCARD', 'diary:timeline']), 1);
        const video = await openedVideo((await ownerKey()).key, await newestEntry());
        const second = RECORDER_TYPES.find((r) => r.mime === usable[1]);
        assert.ok(second);
        assert.equal(video.ref.t, second.t);
        if (second.t === 'video/mp4')
          assert.equal(
            videoCodec(video.bytes)?.slice(0, 4),
            codecOf(second.mime).slice(0, 4)
          );
        const made = await recordedBytes(page);
        assert.ok(
          video.bytes.equals(made),
          `the stored video (${video.bytes.length} bytes, ${videoCodec(video.bytes)}) differs from what the second recorder made (${made.length} bytes, ${videoCodec(made)})`
        );
        assert.ok(video.ref.ms >= 2000 && video.ref.ms < 4500, `${video.ref.ms} ms long`);
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    }
  );

  test(
    `recording: when no type records, the screen says this browser can't record and the camera turns off, in ${engineName(engine)}`,
    { skip: engine === 'webkit' && WEBKIT_MISSING, timeout: 300_000 },
    async () => {
      const { context, page, errors } = await openVideoDiary(engine, undefined, 'every');
      try {
        await unlock(page, errors, createButton(page));
        await page.getByRole('button', { name: 'record', exact: true }).click();
        await stopButton(page).waitFor({ timeout: 15_000 });
        await previewLive(page);
        const { w, h } = await page
          .locator('video')
          .first()
          .evaluate((v: HTMLVideoElement) => ({ w: v.videoWidth, h: v.videoHeight }));
        const usable = await usableInPage(page, w * h);
        await page
          .getByText("this browser can't record video.")
          .waitFor({ timeout: 3000 * usable.length + 10_000 });
        assert.deepEqual(
          await page.evaluate(() => (window as unknown as Made).__made),
          usable
        );
        assert.deepEqual(
          await page.evaluate(() => [
            ...new Set((window as unknown as Recorded).__tracks.map((t) => t.readyState)),
          ]),
          ['ended']
        );
        assert.equal(await local.raw.send(['ZCARD', 'diary:timeline']), 0);
        assert.deepEqual(
          [...bucket.objects.keys()].filter((k) =>
            k.startsWith(`${BUCKET}/diary/photos/`)
          ),
          []
        );
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    }
  );
}

const AVCONVERT = '/usr/bin/avconvert';
const AVCONVERT_MISSING =
  !existsSync(AVCONVERT) &&
  'avconvert is not installed: the single-part plain MP4 was not tried';

/**
 * `fmp4` rewritten by macOS's avconvert, without re-encoding, as a plain MP4
 * (one `moov` holding every sample's place, no fragments), the way a phone
 * saves a video an agent may send; null without avconvert.
 */
function plainMp4(fmp4: Buffer): Buffer | null {
  if (AVCONVERT_MISSING) return null;
  const dir = mkdtempSync(join(tmpdir(), 'diary-video-'));
  try {
    const from = join(dir, 'take.mp4');
    const to = join(dir, 'plain.mp4');
    writeFileSync(from, fmp4);
    execFileSync(
      AVCONVERT,
      ['--source', from, '--preset', 'PresetPassthrough', '--output', to],
      { stdio: 'pipe' }
    );
    const plain = readFileSync(to);
    assert.ok(
      plain.includes('moov') && !plain.includes('moof'),
      'avconvert wrote fragments'
    );
    return plain;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

after(async () => {
  await cameraChrome?.close();
});
