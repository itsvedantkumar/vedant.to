// The ops Worker runs unattended on a cron, so its failure modes are silent by
// design: these cases pin the ones that lose backups or swallow alerts. R2 is
// an in-memory fake with the real list pagination (1000 keys a page, cursor,
// truncated); every network call goes through a stubbed fetch. Both count
// subrequests, because the free plan stops a run at 50.
import { afterEach, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import worker from '../ops/worker/index.mjs';

const BACKUP_CRON = '17 3 * * *';
const HEALTH_CRON = '20 */6 * * *';
const NOW = Date.parse('2026-12-07T03:17:00Z');
const TODAY = '2026-12-07';
const SUBREQUEST_LIMIT = 50;

type Stored = { body: string | ArrayBuffer; etag: string };
type Counter = { n: number };

function etagOf(body: string | ArrayBuffer): string {
  const bytes = typeof body === 'string' ? Buffer.from(body) : Buffer.from(body);
  return createHash('md5').update(bytes).digest('hex');
}

class FakeBucket {
  objects = new Map<string, Stored>();
  puts: string[] = [];
  deletes: string[][] = [];
  counter: Counter;

  constructor(counter: Counter) {
    this.counter = counter;
  }

  seed(key: string, body: string): void {
    this.objects.set(key, { body, etag: etagOf(body) });
  }

  async list(opts: { prefix?: string; cursor?: string; limit?: number } = {}) {
    this.counter.n += 1;
    const limit = Math.min(opts.limit ?? 1000, 1000);
    const keys = [...this.objects.keys()]
      .filter((k) => k.startsWith(opts.prefix ?? ''))
      .sort();
    const start = opts.cursor ? Number(opts.cursor) : 0;
    const page = keys.slice(start, start + limit);
    const end = start + page.length;
    const truncated = end < keys.length;
    return {
      objects: page.map((key) => ({ key, etag: this.objects.get(key)!.etag })),
      truncated,
      ...(truncated ? { cursor: String(end) } : {}),
      delimitedPrefixes: [],
    };
  }

  async get(key: string) {
    this.counter.n += 1;
    const stored = this.objects.get(key);
    if (!stored) return null;
    return {
      body: stored.body,
      httpMetadata: {},
      customMetadata: {},
      json: async () => JSON.parse(String(stored.body)),
    };
  }

  async put(key: string, body: string | ArrayBuffer) {
    this.counter.n += 1;
    this.puts.push(key);
    this.objects.set(key, { body, etag: etagOf(body) });
  }

  async delete(keys: string | string[]) {
    this.counter.n += 1;
    const list = Array.isArray(keys) ? keys : [keys];
    this.deletes.push(list);
    for (const k of list) this.objects.delete(k);
  }
}

type Net = {
  tarballStatus: number;
  deployState: string | null;
  deploymentsStatus: number;
  siteStatus: number;
  resendStatus: number;
  logUrl: string;
  diaryBackupStatus: number;
  diaryAuth: string | null;
  diaryStatus: number;
  diaryRobots: string | null;
  diaryRedirect: string | null;
  // Answers of `POST /api/diary/mirror`, one per call; past the end, a run with
  // nothing left to copy. `throw` makes that fetch reject with a TimeoutError.
  mirror: (MirrorAnswer | 'throw')[];
  mirrorAuth: (string | null)[];
  urls: string[];
  mails: { subject: string; text: string }[];
};

// `raw` answers 200 with that text as the body instead of JSON.
type MirrorAnswer = { status?: number; body?: Record<string, unknown>; raw?: string };

let counter: Counter;
let net: Net;
let assets: FakeBucket;
let backups: FakeBucket;
let logs: string[];
const realFetch = globalThis.fetch;

type Extra = {
  GITHUB_WEBHOOK_SECRET?: string;
  DIARY_URL?: string;
  DIARY_BACKUP_TOKEN?: string;
  DIARY_MIRROR?: string;
};

function env(extra: Extra = {}) {
  return {
    ...extra,
    ASSETS: assets,
    BACKUPS: backups,
    SITE_URL: 'https://site.test',
    SITE_HOST: 'site.test',
    SITE_NAME: 'Test Site',
    REPO: 'owner/repo',
    BRANCH: 'main',
    ALERT_FROM: 'from@site.test',
    ALERT_TO: 'to@site.test',
    RESEND_API_KEY: 're_test',
  };
}

const DIARY_URL = 'https://diary.site.test';
const DIARY = { DIARY_URL, DIARY_BACKUP_TOKEN: 'diary-token' };
const DIARY_BACKUP_BYTES = 2345;
// A failure body the Worker must never echo into its logs or alerts.
const DIARY_ERROR_BODY = 'diary-error-body-do-not-log';
const MIRRORED = { ...DIARY, DIARY_MIRROR: '1' };
const MIRROR_CALLS_MAX = 5;
const MIRROR_URL = `${DIARY_URL}/api/diary/mirror`;
const MIRROR_DONE = { files: 0, copied: 0, bytes: 0, pending: 0, failed: 0, error: null };

beforeEach(() => {
  mock.timers.enable({ apis: ['Date'], now: NOW });
  counter = { n: 0 };
  assets = new FakeBucket(counter);
  backups = new FakeBucket(counter);
  logs = [];
  net = {
    tarballStatus: 200,
    deployState: 'success',
    deploymentsStatus: 200,
    siteStatus: 200,
    resendStatus: 200,
    logUrl: 'https://vercel.com/team/proj/build-log',
    diaryBackupStatus: 200,
    diaryAuth: null,
    diaryStatus: 200,
    diaryRobots: 'noindex, nofollow, noarchive',
    diaryRedirect: null,
    mirror: [],
    mirrorAuth: [],
    urls: [],
    mails: [],
  };
  mock.method(console, 'log', (line: unknown) => logs.push(String(line)));
  mock.method(console, 'warn', () => {});
  mock.method(console, 'error', () => {});
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    counter.n += 1;
    const url = new URL(String(input));
    net.urls.push(url.href);
    if (url.hostname === 'diary.site.test') {
      if (url.pathname === '/api/diary/backup' && init?.method === 'POST') {
        net.diaryAuth = new Headers(init.headers).get('authorization');
        if (net.diaryBackupStatus !== 200) {
          return new Response(DIARY_ERROR_BODY, { status: net.diaryBackupStatus });
        }
        // The diary server writes its export into the same backup bucket.
        const key = `backups/diary-${TODAY}.json`;
        backups.seed(key, 'diary export');
        return Response.json({ key, bytes: DIARY_BACKUP_BYTES, days: 3 });
      }
      if (url.pathname === '/api/diary/mirror' && init?.method === 'POST') {
        net.mirrorAuth.push(new Headers(init.headers).get('authorization'));
        const answer: MirrorAnswer | 'throw' = net.mirror.shift() ?? {
          body: MIRROR_DONE,
        };
        if (answer === 'throw') {
          throw new DOMException('The operation timed out.', 'TimeoutError');
        }
        if (answer.status && answer.status !== 200) {
          return new Response(DIARY_ERROR_BODY, { status: answer.status });
        }
        if (answer.raw !== undefined) return new Response(answer.raw, { status: 200 });
        return Response.json(answer.body);
      }
      if (url.pathname === '/') {
        net.diaryRedirect = init?.redirect ?? null;
        const headers = net.diaryRobots ? { 'x-robots-tag': net.diaryRobots } : undefined;
        return new Response('', { status: net.diaryStatus, headers });
      }
    }
    if (url.hostname === 'site.test') {
      return new Response('<title>Test Site</title>', { status: net.siteStatus });
    }
    if (url.hostname === 'codeload.github.com' || url.pathname.includes('/tarball/')) {
      return new Response(new Uint8Array(4096), { status: net.tarballStatus });
    }
    if (url.hostname === 'api.github.com' && url.pathname.endsWith('/statuses')) {
      return Response.json(
        net.deployState ? [{ state: net.deployState, log_url: net.logUrl }] : []
      );
    }
    if (url.hostname === 'api.github.com' && url.pathname.endsWith('/deployments')) {
      if (net.deploymentsStatus !== 200) {
        return new Response('rate limited', { status: net.deploymentsStatus });
      }
      return Response.json([{ id: 42, sha: 'abcdef1234567890' }]);
    }
    if (url.hostname === 'api.resend.com') {
      const { subject, text } = JSON.parse(String(init?.body));
      net.mails.push({ subject, text });
      return new Response('{}', { status: net.resendStatus });
    }
    throw new Error(`unexpected fetch ${url.href}`);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  mock.timers.reset();
  mock.restoreAll();
});

// Cloudflare passes a context; the handler ignores it and awaits its job,
// because a run handed to waitUntil is cut off 30 seconds after the handler
// returns and the diary mirror takes minutes. A no-op waitUntil here drops
// any work handed to it, so such a run would fail these tests.
type Ctx = { waitUntil: (p: Promise<unknown>) => void };
const scheduled = worker.scheduled as (
  event: { cron: string },
  env: unknown,
  ctx: Ctx
) => Promise<void>;

async function run(cron: string, extra: Extra = {}): Promise<void> {
  await scheduled({ cron }, env(extra), { waitUntil: () => {} });
}

function backupSummary(): Record<string, unknown> {
  const line = logs.find((l) => l.startsWith('{"job":"backup"'));
  assert.ok(line, 'backup summary logged');
  return JSON.parse(line);
}

function daysAgo(n: number): string {
  const d = new Date(`${TODAY}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}

function seedSnapshots(ages: number[]): void {
  for (const age of ages)
    backups.seed(`backups/repo-${daysAgo(age)}.tar.gz`, `snap ${age}`);
}

function snapshotKeys(): string[] {
  return [...backups.objects.keys()].filter((k) => k.startsWith('backups/repo-')).sort();
}

function seedDiaryBackups(ages: number[]): void {
  for (const age of ages)
    backups.seed(`backups/diary-${daysAgo(age)}.json`, `diary ${age}`);
}

function diaryKeys(): string[] {
  return [...backups.objects.keys()].filter((k) => k.startsWith('backups/diary-')).sort();
}

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

test('a failed snapshot prunes nothing', async () => {
  net.tarballStatus = 403;
  seedSnapshots(range(40, 49));
  await run(BACKUP_CRON);
  assert.deepEqual(backups.deletes, []);
  assert.equal(snapshotKeys().length, 10);
});

test('the tarball comes from codeload, not the rate-limited REST API', async () => {
  await run(BACKUP_CRON);
  assert.ok(
    net.urls.includes('https://codeload.github.com/owner/repo/tar.gz/refs/heads/main')
  );
  assert.ok(!net.urls.some((u) => u.startsWith('https://api.github.com/')));
  assert.ok(backups.objects.has(`backups/repo-${TODAY}.tar.gz`));
});

test('a successful run prunes snapshots older than KEEP_DAYS', async () => {
  seedSnapshots(range(1, 40));
  await run(BACKUP_CRON);
  const expected = [TODAY, ...range(1, 30).map(daysAgo)]
    .map((d) => `backups/repo-${d}.tar.gz`)
    .sort();
  assert.deepEqual(snapshotKeys(), expected);
});

test('pruning never leaves fewer than the newest 7 snapshots', async () => {
  seedSnapshots(range(40, 49));
  await run(BACKUP_CRON);
  const expected = [TODAY, ...range(40, 45).map(daysAgo)]
    .map((d) => `backups/repo-${d}.tar.gz`)
    .sort();
  assert.deepEqual(snapshotKeys(), expected);
});

test('the asset mirror pages past 1000 keys in both buckets', async () => {
  for (const i of range(0, 1499)) {
    const key = `fr-mirr/${String(i).padStart(5, '0')}.js`;
    assets.seed(key, `chunk ${i}`);
    backups.seed(`r2-assets/${key}`, `chunk ${i}`);
  }
  assets.seed('i/post/new.webp', 'image');
  await run(BACKUP_CRON);
  assert.deepEqual(
    backups.puts.filter((k) => k.startsWith('r2-assets/')),
    ['r2-assets/i/post/new.webp']
  );
});

test('a backup run stays inside the subrequest limit and says what it left', async () => {
  seedSnapshots(range(1, 40));
  for (const i of range(0, 2499))
    assets.seed(`i/${String(i).padStart(5, '0')}.webp`, `img ${i}`);
  await run(BACKUP_CRON);
  assert.ok(counter.n <= SUBREQUEST_LIMIT, `${counter.n} subrequests`);
  const summary = backupSummary();
  assert.ok(Number(summary.mirrored) > 0);
  assert.equal(Number(summary.mirrored) + Number(summary.mirrorPending), 2500);
  assert.deepEqual(summary.failures, []);
});

test('a listing too big for the subrequest limit stops and reports partial', async () => {
  for (const i of range(0, 59_999))
    assets.seed(`i/${String(i).padStart(6, '0')}.webp`, 'x');
  await run(BACKUP_CRON);
  assert.ok(counter.n <= SUBREQUEST_LIMIT, `${counter.n} subrequests`);
  const failures = backupSummary().failures as string[];
  assert.ok(
    failures.some((f) => /^mirror: .*subrequest/.test(f)),
    failures.join('; ')
  );
  assert.equal(net.mails.length, 1);
});

test('a configured diary is backed up with its bearer token and pruned on its own', async () => {
  seedSnapshots(range(1, 40));
  seedDiaryBackups(range(40, 49));
  await run(BACKUP_CRON, DIARY);
  assert.ok(net.urls.includes(`${DIARY_URL}/api/diary/backup`));
  assert.equal(net.diaryAuth, 'Bearer diary-token');
  const summary = backupSummary();
  assert.deepEqual(summary.diary, {
    key: `backups/diary-${TODAY}.json`,
    bytes: DIARY_BACKUP_BYTES,
  });
  assert.deepEqual(summary.failures, []);
  assert.equal(net.mails.length, 0);
  // Each stem keeps its own newest 7 and its own 30 days.
  assert.deepEqual(
    diaryKeys(),
    [TODAY, ...range(40, 45).map(daysAgo)].map((d) => `backups/diary-${d}.json`).sort()
  );
  assert.deepEqual(
    snapshotKeys(),
    [TODAY, ...range(1, 30).map(daysAgo)].map((d) => `backups/repo-${d}.tar.gz`).sort()
  );
  for (const batch of backups.deletes) {
    const stems = new Set(batch.map((k) => /^backups\/(repo|diary)-/.exec(k)?.[1]));
    assert.equal(stems.size, 1, batch.join(', '));
  }
});

async function diaryBackupFails(status: number): Promise<void> {
  net.diaryBackupStatus = status;
  seedDiaryBackups(range(40, 49));
  await run(BACKUP_CRON, DIARY);
  const summary = backupSummary();
  assert.deepEqual(summary.failures, [`diary: HTTP ${status}`]);
  assert.equal(net.mails.length, 1);
  assert.match(net.mails[0].text, new RegExp(`^diary: HTTP ${status}$`, 'm'));
  // No copy today, so the old ones stay.
  assert.equal(diaryKeys().length, 10);
  assert.ok(![...logs, net.mails[0].text].some((l) => l.includes(DIARY_ERROR_BODY)));
}

test('a diary backup refused with 401 fails the run with one alert', async () => {
  await diaryBackupFails(401);
});

test('a diary backup answering 500 fails the run with one alert', async () => {
  await diaryBackupFails(500);
});

test('a diary without its token or URL is not backed up and is not a failure', async () => {
  await run(BACKUP_CRON, { DIARY_URL });
  assert.equal(backupSummary().diary, 'not configured');
  await run(BACKUP_CRON, { DIARY_BACKUP_TOKEN: 'diary-token' });
  assert.ok(!net.urls.some((u) => u.startsWith(DIARY_URL)));
  for (const line of logs.filter((l) => l.startsWith('{"job":"backup"'))) {
    assert.deepEqual(JSON.parse(line).failures, []);
  }
  assert.equal(net.mails.length, 0);
});

test('a run that prunes both stems, backs up the diary and alerts stays under 50', async () => {
  seedSnapshots(range(1, 60));
  seedDiaryBackups(range(1, 60));
  // Too many assets to list: the mirror spends every subrequest left and fails.
  for (const i of range(0, 59_999))
    assets.seed(`i/${String(i).padStart(6, '0')}.webp`, 'x');
  await run(BACKUP_CRON, DIARY);
  assert.ok(counter.n <= SUBREQUEST_LIMIT, `${counter.n} subrequests`);
  const summary = backupSummary();
  assert.equal(summary.pruned, 30);
  assert.deepEqual(summary.diary, {
    key: `backups/diary-${TODAY}.json`,
    bytes: DIARY_BACKUP_BYTES,
  });
  assert.equal(diaryKeys().length, 31);
  assert.equal(net.mails.length, 1);
});

test('the backup run has finished when scheduled() returns', async () => {
  let handedOff = false;
  await scheduled({ cron: BACKUP_CRON }, env(), {
    waitUntil: () => {
      handedOff = true;
    },
  });
  assert.equal(handedOff, false);
  assert.ok(backups.objects.has(`backups/repo-${TODAY}.tar.gz`));
  backupSummary();
});

function mirrorAnswer(fields: Record<string, unknown>): MirrorAnswer {
  return { body: { ...MIRROR_DONE, ...fields } };
}

test('the diary mirror runs after a stored backup and repeats until nothing is pending', async () => {
  net.mirror = [
    mirrorAnswer({ files: 9, copied: 4, bytes: 400, pending: 5 }),
    mirrorAnswer({ files: 9, copied: 3, bytes: 300, pending: 2 }),
    mirrorAnswer({ files: 9, copied: 2, bytes: 200, pending: 0 }),
  ];
  await run(BACKUP_CRON, MIRRORED);
  const backupAt = net.urls.indexOf(`${DIARY_URL}/api/diary/backup`);
  const mirrorAt = net.urls.indexOf(MIRROR_URL);
  assert.ok(backupAt >= 0 && mirrorAt > backupAt, net.urls.join('\n'));
  assert.deepEqual(net.mirrorAuth, Array(3).fill('Bearer diary-token'));
  const summary = backupSummary();
  assert.deepEqual(summary.diaryMirror, {
    files: 9,
    copied: 9,
    bytes: 900,
    pending: 0,
    failed: 0,
    calls: 3,
  });
  assert.deepEqual(summary.failures, []);
  assert.equal(net.mails.length, 0);
});

test('a mirror call that copies nothing ends the loop', async () => {
  net.mirror = [
    mirrorAnswer({ files: 3, copied: 1, bytes: 10, pending: 2 }),
    mirrorAnswer({ files: 3, copied: 0, bytes: 0, pending: 2 }),
  ];
  await run(BACKUP_CRON, MIRRORED);
  assert.equal(net.mirrorAuth.length, 2);
  assert.deepEqual(backupSummary().failures, ['diary mirror: 2 files not copied']);
  assert.equal(net.mails.length, 1);
});

test('files still pending after 5 calls fail the run with one mail', async () => {
  net.mirror = Array.from({ length: 8 }, () =>
    mirrorAnswer({ files: 100, copied: 10, bytes: 1000, pending: 50, failed: 1 })
  );
  await run(BACKUP_CRON, MIRRORED);
  assert.equal(net.mirrorAuth.length, MIRROR_CALLS_MAX);
  const summary = backupSummary();
  assert.deepEqual(summary.diaryMirror, {
    files: 100,
    copied: 50,
    bytes: 5000,
    pending: 50,
    failed: 1,
    calls: MIRROR_CALLS_MAX,
  });
  assert.deepEqual(summary.failures, ['diary mirror: 51 files not copied']);
  assert.equal(net.mails.length, 1);
  assert.equal(net.mails[0].subject, '[site.test] backup failed');
  assert.match(net.mails[0].text, /^diary mirror: 51 files not copied$/m);
});

test('a safe error name from the mirror travels with the failure line', async () => {
  net.mirror = [mirrorAnswer({ files: 4, copied: 3, failed: 1, error: 'InternalError' })];
  await run(BACKUP_CRON, MIRRORED);
  assert.deepEqual(backupSummary().failures, [
    'diary mirror: 1 files not copied (InternalError)',
  ]);
});

test('an unsafe error string from the mirror is left out of logs and mail', async () => {
  const unsafe = 'AccessDenied: key abc/def not allowed <xml>';
  net.mirror = [mirrorAnswer({ files: 4, copied: 3, failed: 1, error: unsafe })];
  await run(BACKUP_CRON, MIRRORED);
  assert.deepEqual(backupSummary().failures, ['diary mirror: 1 files not copied']);
  assert.equal(net.mails.length, 1);
  assert.ok(![...logs, net.mails[0].text].some((l) => l.includes('AccessDenied')));
});

test('a mirror answering 503 fails the run without reading its body', async () => {
  net.mirror = [{ status: 503 }];
  await run(BACKUP_CRON, MIRRORED);
  assert.equal(net.mirrorAuth.length, 1);
  assert.deepEqual(backupSummary().failures, ['diary mirror: HTTP 503']);
  assert.equal(net.mails.length, 1);
  assert.match(net.mails[0].text, /^diary mirror: HTTP 503$/m);
  assert.ok(![...logs, net.mails[0].text].some((l) => l.includes(DIARY_ERROR_BODY)));
});

test('a mirror answer with bad counts fails the run', async () => {
  for (const bad of [
    { copied: -1 },
    { pending: 1.5 },
    { bytes: '10' },
    { failed: Number.MAX_SAFE_INTEGER + 1 },
    { files: null },
  ]) {
    net.mirror = [mirrorAnswer(bad)];
    net.mails = [];
    logs = [];
    await run(BACKUP_CRON, MIRRORED);
    assert.deepEqual(
      backupSummary().failures,
      ['diary mirror: bad response'],
      JSON.stringify(bad)
    );
    assert.equal(net.mails.length, 1);
  }
});

test('a mirror answering 200 with a body that is not JSON fails the run', async () => {
  net.mirror = [{ raw: '<html>gateway page</html>' }];
  await run(BACKUP_CRON, MIRRORED);
  assert.equal(net.mirrorAuth.length, 1);
  const summary = backupSummary();
  assert.deepEqual(summary.failures, ['diary mirror: bad response']);
  assert.equal(net.mails.length, 1);
  assert.match(net.mails[0].text, /^diary mirror: bad response$/m);
  assert.ok(![...logs, net.mails[0].text].some((l) => l.includes('gateway page')));
});

test('the mirror on without the diary token or URL fails the run with one mail', async () => {
  for (const extra of [
    { DIARY_URL, DIARY_MIRROR: '1' },
    { DIARY_BACKUP_TOKEN: 'diary-token', DIARY_MIRROR: '1' },
    { DIARY_MIRROR: '1' },
  ]) {
    net.mails = [];
    logs = [];
    await run(BACKUP_CRON, extra);
    assert.ok(!net.urls.includes(MIRROR_URL));
    const summary = backupSummary();
    assert.equal(summary.diaryMirror, 'not configured', JSON.stringify(extra));
    assert.deepEqual(summary.failures, ['diary mirror: not configured']);
    assert.equal(net.mails.length, 1);
    assert.equal(net.mails[0].subject, '[site.test] backup failed');
    assert.match(net.mails[0].text, /^diary mirror: not configured$/m);
  }
});

test('a mirror call that times out fails the run with the error name', async () => {
  net.mirror = ['throw'];
  await run(BACKUP_CRON, MIRRORED);
  assert.deepEqual(backupSummary().failures, ['diary mirror: TimeoutError']);
  assert.equal(net.mails.length, 1);
});

test('with the mirror off nothing is called and nothing fails', async () => {
  await run(BACKUP_CRON, DIARY);
  await run(BACKUP_CRON, { ...DIARY, DIARY_MIRROR: '0' });
  assert.ok(!net.urls.includes(MIRROR_URL));
  for (const line of logs.filter((l) => l.startsWith('{"job":"backup"'))) {
    const summary = JSON.parse(line);
    assert.equal(summary.diaryMirror, 'not configured');
    assert.deepEqual(summary.failures, []);
  }
  assert.equal(net.mails.length, 0);
});

test('a failed diary backup skips the mirror', async () => {
  net.diaryBackupStatus = 500;
  await run(BACKUP_CRON, MIRRORED);
  assert.ok(!net.urls.includes(MIRROR_URL));
  const summary = backupSummary();
  assert.equal(summary.diaryMirror, null);
  assert.deepEqual(summary.failures, ['diary: HTTP 500']);
});

test('the heaviest run with the mirror on at its call limit stays under 50', async () => {
  seedSnapshots(range(1, 60));
  seedDiaryBackups(range(1, 60));
  for (const i of range(0, 59_999))
    assets.seed(`i/${String(i).padStart(6, '0')}.webp`, 'x');
  net.mirror = Array.from({ length: 8 }, () =>
    mirrorAnswer({ files: 100, copied: 10, bytes: 1000, pending: 50 })
  );
  await run(BACKUP_CRON, MIRRORED);
  assert.ok(counter.n <= SUBREQUEST_LIMIT, `${counter.n} subrequests`);
  assert.equal(net.mirrorAuth.length, MIRROR_CALLS_MAX);
  const summary = backupSummary();
  assert.equal(summary.pruned, 30);
  assert.equal(diaryKeys().length, 31);
  assert.equal(net.mails.length, 1);
});

test('a failed production deploy alerts once, and its recovery once', async () => {
  net.deployState = 'failure';
  await run(HEALTH_CRON);
  await run(HEALTH_CRON);
  assert.equal(net.mails.length, 1);
  assert.equal(net.mails[0].subject, '[site.test] your latest change did not go live');
  assert.match(net.mails[0].text, /site\.test is still showing the previous version/);
  assert.match(
    net.mails[0].text,
    /^Failed commit: https:\/\/github\.com\/owner\/repo\/commit\/abcdef1234567890$/m
  );
  assert.match(
    net.mails[0].text,
    /^Build log: https:\/\/vercel\.com\/team\/proj\/build-log$/m
  );
  assert.ok(
    net.urls.includes(
      'https://api.github.com/repos/owner/repo/deployments?environment=Production&per_page=1'
    )
  );

  net.deployState = 'success';
  await run(HEALTH_CRON);
  await run(HEALTH_CRON);
  assert.equal(net.mails.length, 2);
  assert.match(net.mails[1].subject, /recovered/);
});

test('a deploy status of error fails too', async () => {
  net.deployState = 'error';
  await run(HEALTH_CRON);
  assert.equal(net.mails.length, 1);
  assert.match(net.mails[0].subject, /did not go live/);
  const state = JSON.parse(String(backups.objects.get('health/state.json')!.body));
  assert.deepEqual(state.last, ['deploy: latest Production deployment error (abcdef1)']);
});

test('a failed deploy alongside a failing route keeps the health-check wording', async () => {
  net.deployState = 'failure';
  net.siteStatus = 503;
  await run(HEALTH_CRON);
  assert.equal(net.mails.length, 1);
  assert.match(net.mails[0].subject, /health check failing/);
  assert.match(net.mails[0].text, /deploy: latest Production deployment failure/);
});

test('an unreachable GitHub keeps a failing deploy failing, with no false recovery', async () => {
  const stored = JSON.stringify({
    failing: true,
    since: '2026-12-06T21:20:00.000Z',
    last: ['deploy: latest Production deployment failure (abcdef1)'],
  });
  backups.seed('health/state.json', stored);
  net.deploymentsStatus = 403;
  await run(HEALTH_CRON);
  assert.equal(net.mails.length, 0);
  assert.ok(!backups.puts.includes('health/state.json'));
  assert.equal(backups.objects.get('health/state.json')!.body, stored);

  // Once GitHub answers again and the deploy is fine, it recovers once.
  net.deploymentsStatus = 200;
  await run(HEALTH_CRON);
  assert.equal(net.mails.length, 1);
  assert.match(net.mails[0].subject, /recovered/);
});

test('an unreachable GitHub while everything passes sends nothing', async () => {
  backups.seed(
    'health/state.json',
    JSON.stringify({ failing: false, since: null, last: [] })
  );
  net.deploymentsStatus = 403;
  await run(HEALTH_CRON);
  await run(HEALTH_CRON);
  assert.equal(net.mails.length, 0);
  assert.ok(!backups.puts.includes('health/state.json'));
});

test('an unreachable GitHub does not hold up recovery of the routes', async () => {
  backups.seed(
    'health/state.json',
    JSON.stringify({
      failing: true,
      since: '2026-12-06T21:20:00.000Z',
      last: ['/: HTTP 503'],
    })
  );
  net.deploymentsStatus = 403;
  await run(HEALTH_CRON);
  assert.equal(net.mails.length, 1);
  assert.match(net.mails[0].subject, /recovered/);
});

test('an undelivered alert does not flip the stored state', async () => {
  net.siteStatus = 503;
  net.resendStatus = 500;
  await run(HEALTH_CRON);
  assert.equal(net.mails.length, 1);
  assert.ok(!backups.puts.includes('health/state.json'));

  net.resendStatus = 200;
  await run(HEALTH_CRON);
  assert.equal(net.mails.length, 2);
  assert.match(net.mails[1].subject, /failing/);
  assert.ok(backups.puts.includes('health/state.json'));
});

test('a healthy diary host is probed without following redirects', async () => {
  await run(HEALTH_CRON, { DIARY_URL });
  assert.ok(net.urls.includes(`${DIARY_URL}/`));
  assert.equal(net.diaryRedirect, 'manual');
  assert.equal(net.mails.length, 0);
});

test('a diary host without noindex fails the health check', async () => {
  net.diaryRobots = null;
  await run(HEALTH_CRON, { DIARY_URL });
  assert.equal(net.mails.length, 1);
  assert.match(net.mails[0].text, /^diary: noindex missing$/m);
});

test('a diary host that redirects fails the health check', async () => {
  net.diaryStatus = 308;
  await run(HEALTH_CRON, { DIARY_URL });
  assert.equal(net.mails.length, 1);
  assert.match(net.mails[0].text, /^diary: HTTP 308$/m);
});

test('no DIARY_URL means no diary probe', async () => {
  await run(HEALTH_CRON);
  assert.ok(!net.urls.some((u) => u.startsWith(DIARY_URL)));
  assert.equal(net.mails.length, 0);
});

// The GitHub webhook: `deployment_status` events, signed with a shared secret.

const SECRET = 'webhook-test-secret';
const SHA = '0123456789abcdef0123456789abcdef01234567';
const MAX_BODY = 262144;

// GitHub numbers deployment statuses in increasing order; each event gets a
// newer id unless a test replays one on purpose.
let nextStatusId = 100;

function deployEvent(
  over: {
    state?: string;
    environment?: string;
    repo?: string;
    sha?: string;
    id?: number;
    logUrl?: string;
  } = {}
): string {
  return JSON.stringify({
    deployment_status: {
      id: over.id ?? ++nextStatusId,
      state: over.state ?? 'failure',
      log_url: over.logUrl ?? 'https://vercel.com/team/proj/log/1',
      target_url: 'https://proj-abc.vercel.app/target/1',
    },
    deployment: { sha: over.sha ?? SHA, environment: over.environment ?? 'Production' },
    repository: { full_name: over.repo ?? 'owner/repo' },
  });
}

function sign(body: string | Uint8Array<ArrayBuffer>, secret = SECRET): string {
  return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

function hookRequest(
  body: string | Uint8Array<ArrayBuffer>,
  opts: { event?: string; headers?: Record<string, string>; path?: string } = {}
): Request {
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
  return new Request(`https://ops.test${opts.path ?? '/github'}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-length': String(bytes.byteLength),
      'x-github-event': opts.event ?? 'deployment_status',
      'x-hub-signature-256': sign(bytes),
      ...opts.headers,
    },
    body: bytes,
  });
}

async function hook(
  req: Request,
  e = env({ GITHUB_WEBHOOK_SECRET: SECRET })
): Promise<Response> {
  return worker.fetch(req, e);
}

function storedState(): {
  failing: boolean;
  since: string | null;
  last: string[];
  deployStatusId?: number | null;
} | null {
  const obj = backups.objects.get('health/state.json');
  return obj ? JSON.parse(String(obj.body)) : null;
}

const DEPLOY_FAILED = 'deploy: latest Production deployment failure (0123456)';

test('the webhook answers 503 and sends nothing when no secret is configured', async () => {
  const res = await hook(hookRequest(deployEvent()), env());
  assert.equal(res.status, 503);
  assert.equal(net.mails.length, 0);
});

test('an unsigned webhook is refused', async () => {
  const req = hookRequest(deployEvent());
  req.headers.delete('x-hub-signature-256');
  assert.equal((await hook(req)).status, 401);
  // JSON is parsed only after the signature is checked.
  const junk = hookRequest('{not json');
  junk.headers.delete('x-hub-signature-256');
  assert.equal((await hook(junk)).status, 401);
  assert.equal(net.mails.length, 0);
});

test('an unsigned request is refused before its body is read', async () => {
  const big = new Uint8Array(MAX_BODY + 1).fill(0x20);
  const req = hookRequest(big, { headers: { 'content-length': '100' } });
  req.headers.delete('x-hub-signature-256');
  assert.equal((await hook(req)).status, 401);
  assert.equal(req.bodyUsed, false);
});

test('a webhook signed with another secret is refused', async () => {
  const body = deployEvent();
  const bad = await hook(
    hookRequest(body, { headers: { 'x-hub-signature-256': sign(body, 'other-secret') } })
  );
  assert.equal(bad.status, 401);
  const garbage = await hook(
    hookRequest(body, { headers: { 'x-hub-signature-256': 'sha256=zz' } })
  );
  assert.equal(garbage.status, 401);
  assert.equal(net.mails.length, 0);
  assert.equal(storedState(), null);
});

test('a webhook body over the size cap is refused before it is read', async () => {
  const declared = hookRequest(deployEvent(), {
    headers: { 'content-length': String(MAX_BODY + 1) },
  });
  assert.equal((await hook(declared)).status, 413);

  const missing = hookRequest(deployEvent());
  missing.headers.delete('content-length');
  assert.equal((await hook(missing)).status, 413);

  // A body longer than the cap is refused whatever content-length claims.
  const big = new Uint8Array(MAX_BODY + 1).fill(0x20);
  const lying = hookRequest(big, { headers: { 'content-length': '100' } });
  assert.equal((await hook(lying)).status, 413);
  assert.equal(net.mails.length, 0);
});

test('a webhook for another repository sends nothing', async () => {
  const res = await hook(hookRequest(deployEvent({ repo: 'someone/else' })));
  assert.equal(res.status, 202);
  assert.equal(net.mails.length, 0);
  assert.equal(storedState(), null);
});

test('ping answers 200, other events 202, a bad payload 400', async () => {
  assert.equal((await hook(hookRequest('{"zen":"hi"}', { event: 'ping' }))).status, 200);
  assert.equal((await hook(hookRequest(deployEvent(), { event: 'push' }))).status, 202);
  assert.equal((await hook(hookRequest('{not json'))).status, 400);
  const noId = JSON.parse(deployEvent());
  delete noId.deployment_status.id;
  assert.equal((await hook(hookRequest(JSON.stringify(noId)))).status, 400);
  assert.equal(net.mails.length, 0);
});

test('any other route still answers 404', async () => {
  const res = await hook(hookRequest(deployEvent(), { path: '/' }));
  assert.equal(res.status, 404);
  const get = await hook(new Request('https://ops.test/github'));
  assert.equal(get.status, 404);
});

test('a signed Production failure mails once, a repeat sends nothing', async () => {
  const res = await hook(hookRequest(deployEvent({ id: 7 })));
  assert.equal(res.status, 200);
  assert.equal(net.mails.length, 1);
  assert.equal(net.mails[0].subject, '[site.test] your latest change did not go live');
  const text = net.mails[0].text;
  assert.match(
    text,
    /^Failed commit: https:\/\/github\.com\/owner\/repo\/commit\/0123456789abcdef0123456789abcdef01234567$/m
  );
  assert.match(text, /^Build log: https:\/\/vercel\.com\/team\/proj\/log\/1$/m);
  assert.match(text, /^What to do: forward this email to your coding agent/m);
  assert.match(text, /^Checked at 2026-12-07T03:17:00\.000Z$/m);
  assert.deepEqual(storedState(), {
    failing: true,
    since: '2026-12-07T03:17:00.000Z',
    last: [DEPLOY_FAILED],
    deployStatusId: 7,
  });

  const again = await hook(hookRequest(deployEvent()));
  assert.equal(again.status, 200);
  assert.equal(net.mails.length, 1);
});

test('the build log line appears only for an https vercel.com or vercel.app URL', async () => {
  const cases: [string, boolean][] = [
    ['https://vercel.com/team/proj/log/1', true],
    ['https://proj-abc.vercel.app/_logs', true],
    ['https://evil.example/x', false],
    ['http://vercel.com/team/proj', false],
    ['https://vercel.com.evil.example/x', false],
    ['https://evilvercel.app/x', false],
    ['https://vercel.app/x', false],
    ['https://user:pw@vercel.com/x', false],
    ['javascript:alert(1)', false],
    ['not a url', false],
  ];
  for (const [url, kept] of cases) {
    net.mails = [];
    backups.objects.delete('health/state.json');
    const res = await hook(hookRequest(deployEvent({ logUrl: url })));
    assert.equal(res.status, 200, url);
    assert.equal(net.mails.length, 1, url);
    const text = net.mails[0].text;
    assert.equal(/^Build log: /m.test(text), kept, url);
    if (kept) assert.ok(text.includes(`Build log: ${url}`), url);
    assert.match(text, /^Failed commit: /m);
    assert.match(text, /^What to do: /m);
  }
});

test('the poll path drops an untrusted build log URL too', async () => {
  net.deployState = 'failure';
  net.logUrl = 'https://evil.example/x';
  await run(HEALTH_CRON);
  assert.equal(net.mails.length, 1);
  assert.doesNotMatch(net.mails[0].text, /Build log/);
  assert.match(net.mails[0].text, /^Failed commit: /m);
});

test('a signed Production success after a failure sends one recovery mail', async () => {
  await hook(hookRequest(deployEvent({ state: 'error' })));
  assert.equal(net.mails.length, 1);
  const res = await hook(hookRequest(deployEvent({ state: 'success' })));
  assert.equal(res.status, 200);
  assert.equal(net.mails.length, 2);
  assert.match(net.mails[1].subject, /recovered/);
  assert.deepEqual(storedState()?.last, []);
  assert.equal(storedState()?.failing, false);

  await hook(hookRequest(deployEvent({ state: 'success' })));
  assert.equal(net.mails.length, 2);
});

test('a deploy recovery leaves a failing route failing', async () => {
  const stored = JSON.stringify({
    failing: true,
    since: '2026-12-06T21:20:00.000Z',
    last: ['/: HTTP 503', 'deploy: latest Production deployment failure (abcdef1)'],
  });
  backups.seed('health/state.json', stored);
  const res = await hook(hookRequest(deployEvent({ state: 'success', id: 9 })));
  assert.equal(res.status, 200);
  assert.equal(net.mails.length, 0);
  assert.deepEqual(storedState(), {
    failing: true,
    since: '2026-12-06T21:20:00.000Z',
    last: ['/: HTTP 503'],
    deployStatusId: 9,
  });
});

test('a deploy that fails while a route is failing is kept when the routes recover', async () => {
  net.siteStatus = 503;
  await run(HEALTH_CRON);
  assert.equal(net.mails.length, 1);
  const routeLines = storedState()!.last;

  await hook(hookRequest(deployEvent()));
  assert.equal(net.mails.length, 2, 'a newly failed deploy mails even while routes fail');
  assert.match(net.mails[1].subject, /health check failing/);
  assert.match(net.mails[1].text, /deploy: latest Production deployment failure/);
  assert.deepEqual(storedState()!.last, [...routeLines, DEPLOY_FAILED]);
  assert.equal(storedState()!.since, '2026-12-07T03:17:00.000Z');

  // Routes are fine again but GitHub rate-limits the poll: still failing.
  net.siteStatus = 200;
  net.deploymentsStatus = 403;
  await run(HEALTH_CRON);
  assert.equal(net.mails.length, 2);
  assert.equal(storedState()!.failing, true);
  assert.deepEqual(storedState()!.last, [DEPLOY_FAILED]);
});

test("a route that fails during a failed deploy is not cleared by the deploy's success", async () => {
  await hook(hookRequest(deployEvent()));
  assert.equal(net.mails.length, 1);

  net.siteStatus = 503;
  net.deploymentsStatus = 403;
  await run(HEALTH_CRON);
  assert.equal(net.mails.length, 1);

  await hook(hookRequest(deployEvent({ state: 'success' })));
  assert.equal(net.mails.length, 1, 'no recovery while the site is down');
  assert.equal(storedState()!.failing, true);
  assert.ok(storedState()!.last.length > 0);
  assert.ok(storedState()!.last.every((line) => !line.startsWith('deploy: ')));
});

test('each newly failed deploy mails once', async () => {
  await hook(hookRequest(deployEvent({ sha: SHA })));
  assert.equal(net.mails.length, 1);
  const other = 'fedcba9876543210fedcba9876543210fedcba98';
  assert.equal((await hook(hookRequest(deployEvent({ sha: other })))).status, 200);
  assert.equal(net.mails.length, 2);
  assert.match(net.mails[1].subject, /did not go live/);
  assert.match(net.mails[1].text, new RegExp(`/commit/${other}$`, 'm'));
  assert.equal(storedState()!.since, '2026-12-07T03:17:00.000Z');
  assert.deepEqual(storedState()!.last, [
    'deploy: latest Production deployment failure (fedcba9)',
  ]);

  await hook(hookRequest(deployEvent({ sha: other })));
  assert.equal(net.mails.length, 2);
});

test('an old success replayed after a newer failure changes nothing', async () => {
  const oldSuccess = deployEvent({ state: 'success', id: 5 });
  assert.equal((await hook(hookRequest(oldSuccess))).status, 200);
  await hook(hookRequest(deployEvent({ id: 6 })));
  assert.equal(net.mails.length, 1);

  const replay = await hook(hookRequest(oldSuccess));
  assert.equal(replay.status, 202);
  assert.equal(net.mails.length, 1);
  assert.equal(storedState()!.failing, true);
  assert.equal(storedState()!.deployStatusId, 6);
});

test('alternating replays of two old deliveries send no mail', async () => {
  const failure = deployEvent({ id: 10 });
  const success = deployEvent({ state: 'success', id: 11 });
  await hook(hookRequest(failure));
  await hook(hookRequest(success));
  assert.equal(net.mails.length, 2);
  for (let i = 0; i < 3; i++) {
    assert.equal((await hook(hookRequest(failure))).status, 202);
    assert.equal((await hook(hookRequest(success))).status, 202);
  }
  assert.equal(net.mails.length, 2);
  assert.equal(storedState()!.failing, false);
});

test('a health run keeps the newest applied delivery id', async () => {
  backups.seed(
    'health/state.json',
    JSON.stringify({
      failing: true,
      since: '2026-12-06T21:20:00.000Z',
      last: [DEPLOY_FAILED],
      deployStatusId: 10,
    })
  );
  await run(HEALTH_CRON);
  assert.equal(net.mails.length, 1);
  assert.match(net.mails[0].subject, /recovered/);
  assert.equal(storedState()!.deployStatusId, 10);

  const replay = await hook(hookRequest(deployEvent({ id: 10 })));
  assert.equal(replay.status, 202);
  assert.equal(net.mails.length, 1);
});

test('Preview failures and pending states send nothing', async () => {
  const preview = await hook(hookRequest(deployEvent({ environment: 'Preview' })));
  assert.equal(preview.status, 202);
  const pending = await hook(hookRequest(deployEvent({ state: 'pending' })));
  assert.equal(pending.status, 202);
  assert.equal(net.mails.length, 0);
  assert.equal(storedState(), null);
});

test('an undelivered webhook alert answers 500 and keeps the stored state', async () => {
  net.resendStatus = 500;
  const body = deployEvent({ id: 20 });
  const res = await hook(hookRequest(body));
  assert.equal(res.status, 500);
  assert.equal(net.mails.length, 1);
  assert.ok(!backups.puts.includes('health/state.json'));

  // A redelivery of the same delivery then succeeds.
  net.resendStatus = 200;
  assert.equal((await hook(hookRequest(body))).status, 200);
  assert.equal(net.mails.length, 2);
  assert.equal(storedState()?.failing, true);
});
