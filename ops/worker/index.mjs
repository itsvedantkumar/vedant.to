// Ops Worker: the free replacement for the scheduled GitHub Actions jobs.
// Two cron triggers land in `scheduled()`; `event.cron` says which one fired.
//
//   BACKUP_CRON  daily   pull the repo tarball from codeload.github.com into
//                        the private backup bucket, prune old copies once
//                        today's is stored, mirror the public assets bucket
//                        into `r2-assets/`.
//   HEALTH_CRON  4x/day  probe the live site and the latest Production
//                        deployment on GitHub; email once when it starts
//                        failing and once when it recovers.
//
// No identity lives here. `scripts/ops-deploy.mjs` derives every var from
// site.config.mjs and the R2 bucket names from the environment, then deploys
// with a generated wrangler config. The one secret, RESEND_API_KEY, is set
// once with `wrangler secret put`.
//
// Free-plan limits shape the code: 50 subrequests and 10 ms CPU per run.
// Every fetch and every R2 call is a subrequest, so the backup run counts
// them: listings page until the budget runs out, the mirror copies what the
// rest allows and converges over successive runs.

const BACKUP_CRON = '17 3 * * *';
const HEALTH_CRON = '20 */6 * * *';
const HEALTH_PATHS = [
  '/',
  '/blog',
  '/rss.xml',
  '/feed.json',
  '/sitemap.xml',
  '/robots.txt',
];
const BACKUP_PREFIX = 'backups/';
const MIRROR_PREFIX = 'r2-assets/';
const STATE_KEY = 'health/state.json';
const KEEP_DAYS = 30;
const KEEP_MIN = 7; // snapshots that survive pruning however old they are
const SUBREQUEST_LIMIT = 50;
const MAX_TARBALL_BYTES = 100 * 1024 * 1024;

export default {
  async scheduled(event, env, ctx) {
    if (event.cron === BACKUP_CRON) {
      ctx.waitUntil(runBackup(env));
    } else if (event.cron === HEALTH_CRON) {
      ctx.waitUntil(runHealth(env));
    } else {
      console.warn(`unknown cron: ${event.cron}`);
    }
  },

  // The Worker has no route, so this only answers `wrangler dev --test-scheduled`.
  async fetch() {
    return new Response('ops worker: cron only', { status: 404 });
  },
};

/** @param {Env} env */
async function runBackup(env) {
  const today = new Date().toISOString().slice(0, 10);
  const key = `${BACKUP_PREFIX}repo-${today}.tar.gz`;
  const summary = {
    key,
    bytes: 0,
    pruned: 0,
    mirrored: 0,
    mirrorPending: 0,
    failures: [],
  };
  // The tarball fetch, its put and a possible alert are always spent.
  const budget = { left: SUBREQUEST_LIMIT - 3 };

  try {
    // codeload directly: the REST tarball endpoint is rate limited per IP and
    // redirects here anyway, which costs a second subrequest.
    const res = await fetch(
      `https://codeload.github.com/${env.REPO}/tar.gz/refs/heads/${env.BRANCH}`,
      { headers: { 'User-Agent': `${env.SITE_NAME}-ops-worker` } }
    );
    if (!res.ok) throw new Error(`tarball fetch ${res.status}`);
    // codeload streams without Content-Length; R2 needs a known size, so buffer.
    const body = await res.arrayBuffer();
    if (body.byteLength > MAX_TARBALL_BYTES)
      throw new Error(`tarball ${body.byteLength} bytes exceeds cap`);
    if (body.byteLength < 1024)
      throw new Error(`tarball suspiciously small: ${body.byteLength} bytes`);
    await env.BACKUPS.put(key, body, {
      httpMetadata: { contentType: 'application/gzip' },
    });
    summary.bytes = body.byteLength;
  } catch (err) {
    summary.failures.push(`snapshot: ${message(err)}`);
  }

  // Without today's copy, pruning would only shrink what is left.
  if (summary.bytes > 0) {
    try {
      summary.pruned = await pruneOldBackups(env, today, budget);
    } catch (err) {
      summary.failures.push(`prune: ${message(err)}`);
    }
  }

  try {
    const mirror = await mirrorAssets(env, budget);
    summary.mirrored = mirror.copied;
    summary.mirrorPending = mirror.pending;
    if (!mirror.listed)
      summary.failures.push('mirror: assets listing cut short by the subrequest limit');
  } catch (err) {
    summary.failures.push(`mirror: ${message(err)}`);
  }

  console.log(JSON.stringify({ job: 'backup', ...summary }));
  if (summary.failures.length > 0) {
    await sendAlert(env, `[${env.SITE_HOST}] backup failed`, summary.failures.join('\n'));
  }
}

/**
 * Delete dated snapshots older than KEEP_DAYS, always keeping the newest
 * KEEP_MIN. Returns the count removed.
 */
async function pruneOldBackups(env, today, budget) {
  const cutoff = new Date(`${today}T00:00:00Z`);
  cutoff.setUTCDate(cutoff.getUTCDate() - KEEP_DAYS);
  const listed = await listAll(env.BACKUPS, `${BACKUP_PREFIX}repo-`, budget);
  if (!listed.complete) throw new Error('listing cut short by the subrequest limit');
  const dated = listed.objects
    .map((o) => ({ key: o.key, m: /repo-(\d{4}-\d{2}-\d{2})\.tar\.gz$/.exec(o.key) }))
    .filter((o) => o.m)
    .sort((a, b) => b.m[1].localeCompare(a.m[1]));
  const stale = dated
    .slice(KEEP_MIN)
    .filter((o) => new Date(`${o.m[1]}T00:00:00Z`) < cutoff);
  if (stale.length === 0) return 0;
  if (budget.left < 1) throw new Error('no subrequest left for the delete');
  budget.left -= 1;
  await env.BACKUPS.delete(stale.map((o) => o.key));
  return stale.length;
}

/**
 * Copy assets whose etag differs into the backup bucket, as many as the
 * subrequest budget allows (a get and a put each). `listed` is false when the
 * assets listing ran out of budget before its last page.
 */
async function mirrorAssets(env, budget) {
  const mirrored = await listAll(env.BACKUPS, MIRROR_PREFIX, budget);
  if (!mirrored.complete)
    throw new Error('mirror listing cut short by the subrequest limit');
  const live = await listAll(env.ASSETS, undefined, budget);
  const have = new Map(
    mirrored.objects.map((o) => [o.key.slice(MIRROR_PREFIX.length), o.etag])
  );
  const pending = live.objects.filter(
    (o) => !o.key.startsWith(BACKUP_PREFIX) && have.get(o.key) !== o.etag
  );
  let copied = 0;
  for (const obj of pending) {
    if (budget.left < 2) break;
    budget.left -= 2;
    const src = await env.ASSETS.get(obj.key);
    if (!src) continue;
    await env.BACKUPS.put(`${MIRROR_PREFIX}${obj.key}`, src.body, {
      httpMetadata: src.httpMetadata,
      customMetadata: src.customMetadata,
    });
    copied += 1;
  }
  return { copied, pending: pending.length - copied, listed: live.complete };
}

/**
 * Every key under `prefix`, one subrequest per page of up to 1000.
 * `complete` is false when the budget ran out before the last page.
 */
async function listAll(bucket, prefix, budget) {
  const objects = [];
  let cursor;
  do {
    if (budget.left < 1) return { objects, complete: false };
    budget.left -= 1;
    const page = await bucket.list({ prefix, cursor });
    objects.push(...page.objects);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return { objects, complete: true };
}

/** @param {Env} env */
async function runHealth(env) {
  const failures = [];
  const checks = await Promise.all(
    HEALTH_PATHS.map(async (path) => {
      const url = `${env.SITE_URL}${path}`;
      try {
        const res = await fetch(url, {
          headers: { 'User-Agent': `${env.SITE_NAME}-ops-worker` },
          signal: AbortSignal.timeout(20_000),
        });
        if (res.status !== 200) return `${path}: HTTP ${res.status}`;
        if (path === '/') {
          const html = await res.text();
          if (!html.includes(env.SITE_NAME)) return `/: site name missing from homepage`;
        }
        return null;
      } catch (err) {
        return `${path}: ${message(err)}`;
      }
    })
  );
  for (const c of checks) if (c) failures.push(c);
  const deploy = await checkDeploy(env);
  const prev = await readState(env);
  // A skipped check knows nothing new: carry the last run's deploy verdict so
  // an unreachable GitHub neither raises nor clears the alert.
  if (deploy === DEPLOY_SKIPPED) {
    for (const line of prev.last) if (line.startsWith(DEPLOY_LINE)) failures.push(line);
  } else if (deploy) {
    failures.push(deploy);
  }

  const now = new Date().toISOString();
  const failing = failures.length > 0;
  console.log(JSON.stringify({ job: 'health', failing, failures, at: now }));
  if (failing === prev.failing) return;

  const delivered = failing
    ? await sendAlert(
        env,
        `[${env.SITE_HOST}] health check failing`,
        `${failures.join('\n')}\n\nChecked at ${now}`
      )
    : await sendAlert(
        env,
        `[${env.SITE_HOST}] health check recovered`,
        `All checks pass again at ${now}.\nFailing since ${prev.since ?? 'unknown'}.`
      );
  // An alert that never arrived must not be recorded as sent: keep the old
  // state so the next run tries again.
  if (!delivered) return;
  const next = failing
    ? { failing: true, since: now, last: failures }
    : { failing: false, since: null, last: [] };
  await env.BACKUPS.put(STATE_KEY, JSON.stringify(next), {
    httpMetadata: { contentType: 'application/json' },
  });
}

const DEPLOY_LINE = 'deploy: ';
const DEPLOY_SKIPPED = Symbol('deploy check skipped');

/**
 * The latest Production deployment on GitHub, as a failing line when its
 * newest status is `failure` or `error`, else null. A failed build leaves the
 * previous deploy serving, so the route probes cannot see it. Anything but a
 * 200 from GitHub returns DEPLOY_SKIPPED: its rate limit is not the site
 * failing, and not proof the deploy recovered either.
 */
async function checkDeploy(env) {
  const api = `https://api.github.com/repos/${env.REPO}`;
  const init = {
    headers: {
      'User-Agent': `${env.SITE_NAME}-ops-worker`,
      Accept: 'application/vnd.github+json',
    },
    signal: AbortSignal.timeout(20_000),
  };
  try {
    const list = await fetch(
      `${api}/deployments?environment=Production&per_page=1`,
      init
    );
    if (list.status !== 200) throw new Error(`deployments ${list.status}`);
    const [deployment] = await list.json();
    if (!deployment) return null;
    const res = await fetch(
      `${api}/deployments/${deployment.id}/statuses?per_page=1`,
      init
    );
    if (res.status !== 200) throw new Error(`statuses ${res.status}`);
    const [status] = await res.json();
    if (status?.state !== 'failure' && status?.state !== 'error') return null;
    return `${DEPLOY_LINE}latest Production deployment ${status.state} (${String(deployment.sha).slice(0, 7)})`;
  } catch (err) {
    console.warn(`deploy check skipped: ${message(err)}`);
    return DEPLOY_SKIPPED;
  }
}

async function readState(env) {
  try {
    const obj = await env.BACKUPS.get(STATE_KEY);
    if (!obj) return { failing: false, since: null, last: [] };
    const parsed = await obj.json();
    return {
      failing: Boolean(parsed.failing),
      since: typeof parsed.since === 'string' ? parsed.since : null,
      last: Array.isArray(parsed.last)
        ? parsed.last.filter((line) => typeof line === 'string')
        : [],
    };
  } catch {
    return { failing: false, since: null, last: [] };
  }
}

/**
 * Email through Resend. Returns whether Resend accepted it; missing secrets
 * and failed sends log instead of throwing so a run still completes.
 */
async function sendAlert(env, subject, text) {
  if (!env.RESEND_API_KEY || !env.ALERT_TO) {
    console.warn(`alert not sent (RESEND_API_KEY/ALERT_TO unset): ${subject}`);
    return false;
  }
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ from: env.ALERT_FROM, to: env.ALERT_TO, subject, text }),
    });
    if (res.ok) return true;
    console.error(`resend ${res.status}: ${await res.text()}`);
  } catch (err) {
    console.error(`resend: ${message(err)}`);
  }
  return false;
}

function message(err) {
  return err instanceof Error ? err.message : String(err);
}

/**
 * @typedef {object} Env
 * @property {R2Bucket} ASSETS   public assets bucket, read only here
 * @property {R2Bucket} BACKUPS  private backup bucket
 * @property {string} SITE_URL   e.g. https://example.com
 * @property {string} SITE_HOST
 * @property {string} SITE_NAME
 * @property {string} REPO       owner/name on GitHub
 * @property {string} BRANCH
 * @property {string} ALERT_FROM verified Resend sender
 * @property {string} ALERT_TO   securityContact from site.config
 * @property {string} [RESEND_API_KEY] secret
 */
