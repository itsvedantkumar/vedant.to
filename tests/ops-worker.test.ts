// The ops Worker runs unattended on a cron, so its failure modes are silent by
// design: these cases pin the ones that lose backups or swallow alerts. R2 is
// an in-memory fake with the real list pagination (1000 keys a page, cursor,
// truncated); every network call goes through a stubbed fetch. Both count
// subrequests, because the free plan stops a run at 50.
import { afterEach, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
  urls: string[];
  mails: { subject: string; text: string }[];
};

let counter: Counter;
let net: Net;
let assets: FakeBucket;
let backups: FakeBucket;
let logs: string[];
const realFetch = globalThis.fetch;

function env() {
  return {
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
    if (url.hostname === 'site.test') {
      return new Response('<title>Test Site</title>', { status: net.siteStatus });
    }
    if (url.hostname === 'codeload.github.com' || url.pathname.includes('/tarball/')) {
      return new Response(new Uint8Array(4096), { status: net.tarballStatus });
    }
    if (url.hostname === 'api.github.com' && url.pathname.endsWith('/statuses')) {
      return Response.json(net.deployState ? [{ state: net.deployState }] : []);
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

async function run(cron: string): Promise<void> {
  const pending: Promise<unknown>[] = [];
  await worker.scheduled({ cron }, env(), {
    waitUntil: (p: Promise<unknown>) => pending.push(p),
  });
  await Promise.all(pending);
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

test('a failed production deploy alerts once, and its recovery once', async () => {
  net.deployState = 'failure';
  await run(HEALTH_CRON);
  await run(HEALTH_CRON);
  assert.equal(net.mails.length, 1);
  assert.match(net.mails[0].subject, /failing/);
  assert.match(net.mails[0].text, /deploy.*failure/);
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
  assert.match(net.mails[0].text, /deploy.*error/);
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
