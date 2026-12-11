// Browser test of the diary on the production build: `npm run e2e:diary`,
// after `npm run build` (docs/diary.md).
//
// A real redis-server behind the Upstash bridge, `next start`, and Chrome with
// a virtual passkey authenticator (CDP WebAuthn). The page opens with a
// one-time setup code (written straight into Redis, as the CMS would mint
// it), makes the diary's passkey and unlocks with it, which creates the
// diary; V connects an agent, the agent writes through its link over MCP
// (from Node, as an agent would), and the page shows what it wrote. The raw
// store holds only ciphertext; deleting, turning the agent off, adding a
// second passkey on another authenticator, removing the first, idle-locking
// and a passkey without PRF follow. Every non-local request is answered with
// an empty 204, and any analytics request fails the run.
// E2E_SCREENSHOTS=<dir> saves a PNG of each screen, light and dark (not
// DIARY_*: tests/setup.mjs clears that prefix).
import { after, afterEach, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser, BrowserContext, CDPSession, Page } from 'playwright-core';
import { dayBounds, dayIn, formatDay, formatTime, isoIn } from '@/lib/diary/day';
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
const TOOLS = [
  'add_entry',
  'read_entries',
  'list_days',
  'search_entries',
  'delete_entry',
];

let local: LocalUpstash;
let server: Server;
let browser: Browser;
let origin: string;
let anyFailed = false;
const analytics: string[] = [];

before(async () => {
  local = await startLocalUpstash();
  const port = await freePort();
  server = await startServer(port, {
    UPSTASH_REDIS_REST_URL: local.url,
    UPSTASH_REDIS_REST_TOKEN: 'local-test',
    VERCEL_ENV: undefined,
    VERCEL_URL: undefined,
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

async function sessionCookie(context: BrowserContext): Promise<string | undefined> {
  return (await context.cookies(origin)).find((c) => c.name === 'diary_session')?.value;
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
  const beforeSecond = Date.now();
  await agent.tool('add_entry', { text: SECOND });
  const afterSecond = Date.now();

  // Back to the diary: it loads afresh and shows both, oldest first.
  await page.getByRole('button', { name: 'diary', exact: true }).click();
  const day = page.getByRole('region', {
    name: new RegExp(`^${formatDay(today)} · today$`),
  });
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
  assert.match(
    await rows.nth(0).innerText(),
    new RegExp(`${FIRST}[\\s\\S]*via ${AGENT}`)
  );
  assert.match(await rows.nth(1).innerText(), /via e2e agent/);
  // Plain text: the agent's markup shows as typed and renders nothing.
  await rows.nth(1).getByText(SECOND, { exact: true }).waitFor();
  assert.equal(await rows.nth(1).locator('b').count(), 0);
  await shot(page, '4-timeline');

  for (const value of await rawDiaryValues()) {
    assert.ok(!value.includes(MARKER), value);
    assert.ok(!value.includes('breakfast'), value);
    assert.ok(!value.includes(secret), value);
  }

  // Delete the first entry: two steps, no dialog.
  page.on('dialog', (d) => assert.fail(`unexpected dialog: ${d.message()}`));
  await rows
    .nth(0)
    .getByRole('button', { name: /^delete the / })
    .click();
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
  const locked = page.waitForResponse((r) => r.url().endsWith('/api/diary/lock'));
  await page.clock.fastForward('15:30');
  await page.getByText('locked after 15 minutes without activity.').waitFor();
  await locked;
  assert.equal(await sessionCookie(context), undefined);
  assert.equal(await day.count(), 0);
  await shot(page, '5-idle-locked');

  await page.setViewportSize({ width: 375, height: 812 });
  await unlock(page, errors);
  await day.getByText(SECOND, { exact: true }).waitFor();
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
