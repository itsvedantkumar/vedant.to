// Ops Worker: the free replacement for the scheduled GitHub Actions jobs.
// Two cron triggers land in `scheduled()`; `event.cron` says which one fired.
//
//   BACKUP_CRON  daily   pull the repo tarball from codeload.github.com into
//                        the private backup bucket, prune old copies once
//                        today's is stored, ask the diary to write its
//                        encrypted export there too and prune those, then
//                        mirror the public assets bucket into `r2-assets/`,
//                        and, with DIARY_MIRROR=1, ask the diary to copy its
//                        files to the second store (the copying runs there).
//   HEALTH_CRON  4x/day  probe the live site, the diary host and the latest
//                        Production deployment on GitHub; email once when it
//                        starts failing and once when it recovers.
//
// One route, `POST /github`, takes GitHub's `deployment_status` webhook so a
// failed Production deploy emails within a minute instead of at the next
// health run. It shares the health state, so the two never mail twice for the
// same failure. Every other request answers 404.
//
// No identity lives here. `scripts/ops-deploy.mjs` derives every var from
// site.config.mjs and the R2 bucket names from the environment, then deploys
// with a generated wrangler config. The secrets, RESEND_API_KEY,
// GITHUB_WEBHOOK_SECRET and DIARY_BACKUP_TOKEN, are set once with
// `wrangler secret put`.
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
const WEBHOOK_PATH = '/github';
// A deployment_status payload is a few KB. The cap bounds the CPU an
// unauthenticated caller can spend: the body is read and hashed only below it.
const MAX_WEBHOOK_BYTES = 262144;
// Each mirror call copies for about 40 s inside a 60 s function; the loop stops
// early once a call finishes the work or copies nothing.
const MIRROR_CALLS_MAX = 5;
const MIRROR_TIMEOUT_MS = 70_000;
// The only shape of error text from the mirror that may reach a log or a mail.
const ERROR_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

export default {
  // Awaited, not handed to waitUntil: Cloudflare waits for a cron handler's
  // promise up to 15 minutes, while waitUntil work is cut off 30 s after the
  // handler returns, and the diary mirror can take minutes.
  async scheduled(event, env) {
    if (event.cron === BACKUP_CRON) {
      await runBackup(env);
    } else if (event.cron === HEALTH_CRON) {
      await runHealth(env);
    } else {
      console.warn(`unknown cron: ${event.cron}`);
    }
  },

  /**
   * @param {Request} request
   * @param {Env} env
   */
  async fetch(request, env) {
    if (request.method === 'POST' && new URL(request.url).pathname === WEBHOOK_PATH) {
      return handleGitHubWebhook(request, env);
    }
    return reply(404, 'not found');
  },
};

/** @param {Env} env */
async function runBackup(env) {
  const today = new Date().toISOString().slice(0, 10);
  const key = `${BACKUP_PREFIX}repo-${today}.tar.gz`;
  const mirrorOn = env.DIARY_MIRROR === '1';
  const summary = {
    key,
    bytes: 0,
    pruned: 0,
    diary: null,
    diaryPruned: 0,
    diaryMirror: mirrorOn ? null : 'not configured',
    mirrored: 0,
    mirrorPending: 0,
    failures: [],
  };
  // The tarball fetch, its put, the diary call and a possible alert are always
  // spent, and so are the diary mirror's calls when it is on.
  const budget = {
    left: SUBREQUEST_LIMIT - 4 - (mirrorOn ? MIRROR_CALLS_MAX : 0),
  };
  let stored = false;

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
      summary.pruned = await pruneOldBackups(env, today, budget, 'repo-', '.tar.gz');
    } catch (err) {
      summary.failures.push(`prune: ${message(err)}`);
    }
  }

  if (env.DIARY_BACKUP_TOKEN && env.DIARY_URL) {
    try {
      const res = await fetch(`${env.DIARY_URL}/api/diary/backup`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.DIARY_BACKUP_TOKEN}` },
        signal: AbortSignal.timeout(30_000),
      });
      // Status only: the body of a failure is never logged or mailed.
      if (res.status !== 200) {
        summary.failures.push(`diary: HTTP ${res.status}`);
      } else {
        const { key: diaryKey, bytes } = await res.json();
        summary.diary = { key: diaryKey, bytes };
        stored = true;
      }
    } catch (err) {
      summary.failures.push(`diary: ${err instanceof Error ? err.name : String(err)}`);
    }
    if (stored) {
      try {
        summary.diaryPruned = await pruneOldBackups(
          env,
          today,
          budget,
          'diary-',
          '.json'
        );
      } catch (err) {
        summary.failures.push(`diary prune: ${message(err)}`);
      }
    }
  } else {
    summary.diary = 'not configured';
    // DIARY_MIRROR=1 means a second copy is expected every night: missing
    // config is a failure, never silence.
    if (mirrorOn) {
      summary.diaryMirror = 'not configured';
      summary.failures.push('diary mirror: not configured');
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

  // Only after today's export is stored, so the second copy holds it too.
  if (mirrorOn && stored) await mirrorDiary(env, summary);

  console.log(JSON.stringify({ job: 'backup', ...summary }));
  if (summary.failures.length > 0) {
    await sendAlert(env, `[${env.SITE_HOST}] backup failed`, summary.failures.join('\n'));
  }
}

/**
 * Delete `${stem}<YYYY-MM-DD>${ext}` snapshots older than KEEP_DAYS, always
 * keeping the newest KEEP_MIN of that stem. Returns the count removed.
 */
async function pruneOldBackups(env, today, budget, stem, ext) {
  const cutoff = new Date(`${today}T00:00:00Z`);
  cutoff.setUTCDate(cutoff.getUTCDate() - KEEP_DAYS);
  const prefix = `${BACKUP_PREFIX}${stem}`;
  const listed = await listAll(env.BACKUPS, prefix, budget);
  if (!listed.complete) throw new Error('listing cut short by the subrequest limit');
  const dated = listed.objects
    .map((o) => ({ key: o.key, date: o.key.slice(prefix.length, -ext.length) }))
    .filter((o) => o.key.endsWith(ext) && /^\d{4}-\d{2}-\d{2}$/.test(o.date))
    .sort((a, b) => b.date.localeCompare(a.date));
  const stale = dated
    .slice(KEEP_MIN)
    .filter((o) => new Date(`${o.date}T00:00:00Z`) < cutoff);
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
 * Ask the diary to copy its exports and entry files to the second store,
 * again while a call leaves files pending and still copied some, up to
 * MIRROR_CALLS_MAX calls. Copied and bytes are summed over the calls; files,
 * pending and failed come from the last one. Only status codes, counts and an
 * error name matching ERROR_NAME reach `summary`; a failure body is never read.
 */
async function mirrorDiary(env, summary) {
  const total = { files: 0, copied: 0, bytes: 0, pending: 0, failed: 0, calls: 0 };
  summary.diaryMirror = total;
  let error = null;
  for (;;) {
    total.calls += 1;
    let res;
    try {
      res = await fetch(`${env.DIARY_URL}/api/diary/mirror`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.DIARY_BACKUP_TOKEN}` },
        signal: AbortSignal.timeout(MIRROR_TIMEOUT_MS),
      });
    } catch (err) {
      summary.failures.push(`diary mirror: ${errorName(err)}`);
      return;
    }
    if (res.status !== 200) {
      summary.failures.push(`diary mirror: HTTP ${res.status}`);
      return;
    }
    let body;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    const counts = ['files', 'copied', 'bytes', 'pending', 'failed'];
    if (!body || !counts.every((k) => Number.isSafeInteger(body[k]) && body[k] >= 0)) {
      summary.failures.push('diary mirror: bad response');
      return;
    }
    total.files = body.files;
    total.copied += body.copied;
    total.bytes += body.bytes;
    total.pending = body.pending;
    total.failed = body.failed;
    error = body.error;
    if (body.pending === 0 || body.copied === 0 || total.calls >= MIRROR_CALLS_MAX) break;
  }
  const left = total.pending + total.failed;
  if (left > 0) {
    const name = typeof error === 'string' && ERROR_NAME.test(error) ? ` (${error})` : '';
    summary.failures.push(`diary mirror: ${left} files not copied${name}`);
  }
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
  const checks = await Promise.all([
    ...HEALTH_PATHS.map(async (path) => {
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
    }),
    ...(env.DIARY_URL ? [checkDiary(env)] : []),
  ]);
  for (const c of checks) if (c) failures.push(c);
  const deploy = await checkDeploy(env);
  const prev = await readState(env);
  let failedDeploy;
  // A skipped check knows nothing new: carry the last run's deploy verdict so
  // an unreachable GitHub neither raises nor clears the alert.
  if (deploy === DEPLOY_SKIPPED) {
    for (const line of prev.last) if (line.startsWith(DEPLOY_LINE)) failures.push(line);
  } else if (deploy) {
    failedDeploy = deploy;
    failures.push(deployLine(deploy));
  }

  const now = new Date().toISOString();
  console.log(
    JSON.stringify({ job: 'health', failing: failures.length > 0, failures, at: now })
  );
  await settle(env, prev, failures, now, { deploy: failedDeploy });
}

/**
 * The diary host's failing line, or null. A redirect is a failure, not
 * something to follow: the host must answer itself, and every response it
 * gives must keep search engines out.
 */
async function checkDiary(env) {
  try {
    const res = await fetch(`${env.DIARY_URL}/`, {
      redirect: 'manual',
      headers: { 'User-Agent': `${env.SITE_NAME}-ops-worker` },
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status !== 200) return `diary: HTTP ${res.status}`;
    if (!(res.headers.get('x-robots-tag') ?? '').includes('noindex'))
      return 'diary: noindex missing';
    return null;
  } catch (err) {
    return `diary: ${message(err)}`;
  }
}

/**
 * The build log link, only when it is an https URL on vercel.com or a
 * `*.vercel.app` host with no credentials; anything else (the field comes from
 * a webhook payload) is dropped like an unknown URL.
 *
 * @param {string | null | undefined} raw
 * @returns {string | null}
 */
function trustedLogUrl(raw) {
  if (!raw) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const { hostname } = url;
  const host = hostname === 'vercel.com' || hostname.endsWith('.vercel.app');
  if (url.protocol !== 'https:' || !host || url.username || url.password) return null;
  return url.href;
}

/**
 * Compare `failures` with the stored state. Mails when the site starts
 * failing, when it recovers, and when a deploy fails that the stored lines
 * do not already name (by sha), so each failed deploy is announced once even
 * while something else is failing. Any other change to the lines is stored
 * silently, so the poll and the webhook each see the other's latest half.
 * Returns false only when a needed alert was not delivered: the old state is
 * then kept so the next run or redelivery tries again.
 *
 * @param {Env} env
 * @param {State} prev
 * @param {string[]} failures
 * @param {string} now
 * @param {{ deploy?: Deploy, deployStatusId?: number }} [applied]
 *   the failed deploy behind a deploy line, when known, and the webhook
 *   delivery being applied
 */
async function settle(env, prev, failures, now, { deploy, deployStatusId } = {}) {
  const failing = failures.length > 0;
  const deploySha = (/** @type {string} */ line) => line.slice(line.lastIndexOf('('));
  const knownDeploys = new Set(
    prev.last.filter((line) => line.startsWith(DEPLOY_LINE)).map(deploySha)
  );
  const newDeploy = failures.some(
    (line) => line.startsWith(DEPLOY_LINE) && !knownDeploys.has(deploySha(line))
  );

  if (failing !== prev.failing || newDeploy) {
    let subject;
    let text;
    if (!failing) {
      subject = `[${env.SITE_HOST}] health check recovered`;
      text = `All checks pass again at ${now}.\nFailing since ${prev.since ?? 'unknown'}.`;
    } else if (failures.every((line) => line.startsWith(DEPLOY_LINE))) {
      // Written for the owner, not an operator: the live site is fine.
      subject = `[${env.SITE_HOST}] your latest change did not go live`;
      const lines = [
        `The newest version of the site failed to build, so ${env.SITE_HOST} is still showing the previous version. Visitors see nothing broken.`,
        '',
      ];
      if (deploy)
        lines.push(`Failed commit: https://github.com/${env.REPO}/commit/${deploy.sha}`);
      const logUrl = trustedLogUrl(deploy?.logUrl);
      if (logUrl) lines.push(`Build log: ${logUrl}`);
      lines.push(
        '',
        'What to do: forward this email to your coding agent, or undo your last change in the CMS and save again.',
        '',
        `Checked at ${now}`
      );
      text = lines.join('\n');
    } else {
      subject = `[${env.SITE_HOST}] health check failing`;
      text = `${failures.join('\n')}\n\nChecked at ${now}`;
    }
    if (!(await sendAlert(env, subject, text))) return false;
  }

  /** @type {State} */
  const next = {
    failing,
    since: failing ? (prev.failing ? prev.since : now) : null,
    last: failures,
    deployStatusId: deployStatusId ?? prev.deployStatusId,
  };
  if (JSON.stringify(next) === JSON.stringify(prev)) return true;
  await env.BACKUPS.put(STATE_KEY, JSON.stringify(next), {
    httpMetadata: { contentType: 'application/json' },
  });
  return true;
}

/**
 * GitHub `deployment_status` webhook. Only a correctly signed event for this
 * repo's Production environment touches the state; everything else is
 * refused or acknowledged without effect. GitHub's signature covers only the
 * body, so a captured delivery stays valid forever: the state keeps the id of
 * the newest status applied, and a delivery whose id is not newer (a replay,
 * or one that arrives out of order) is ignored.
 *
 * @param {Request} request
 * @param {Env} env
 */
async function handleGitHubWebhook(request, env) {
  if (!env.GITHUB_WEBHOOK_SECRET) return reply(503, 'webhook secret not configured');
  // Checked before the body is read, so an unsigned request costs nothing.
  const signature = /^sha256=([0-9a-f]{64})$/.exec(
    request.headers.get('x-hub-signature-256') ?? ''
  );
  if (!signature) return reply(401, 'bad signature');
  const declared = Number(request.headers.get('content-length'));
  if (!(declared > 0 && declared <= MAX_WEBHOOK_BYTES))
    return reply(413, 'payload too large');
  const body = await readCapped(request, MAX_WEBHOOK_BYTES);
  if (!body) return reply(413, 'payload too large');
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(env.GITHUB_WEBHOOK_SECRET),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify']
  );
  const expected = Uint8Array.from(signature[1].match(/../g) ?? [], (h) =>
    parseInt(h, 16)
  );
  // verify() compares in constant time.
  if (!(await crypto.subtle.verify('HMAC', key, expected, body))) {
    return reply(401, 'bad signature');
  }

  const event = request.headers.get('x-github-event');
  if (event === 'ping') return reply(200, 'pong');
  if (event !== 'deployment_status') return reply(202, 'ignored');
  let payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return reply(400, 'invalid JSON');
  }
  if (
    payload?.repository?.full_name !== env.REPO ||
    payload?.deployment?.environment !== 'Production'
  ) {
    return reply(202, 'ignored');
  }
  const status = payload.deployment_status;
  const state = status?.state;
  if (state !== 'failure' && state !== 'error' && state !== 'success') {
    return reply(202, 'ignored');
  }
  const sha = payload.deployment.sha;
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) {
    return reply(400, 'invalid deployment sha');
  }
  if (!Number.isSafeInteger(status.id) || status.id <= 0) {
    return reply(400, 'invalid deployment status id');
  }
  const logUrl = status.log_url || status.target_url;
  const outcome = await recordDeploy(env, status.id, {
    sha,
    state,
    logUrl: typeof logUrl === 'string' ? logUrl : null,
  });
  if (outcome === 'stale')
    return reply(202, 'ignored: not newer than the last applied status');
  return outcome === 'delivered' ? reply(200, 'ok') : reply(500, 'alert not delivered');
}

/**
 * Apply one Production deploy result to the stored health state: replace the
 * deploy line, keep any failing route lines. A status id not newer than the
 * stored one is `stale` and changes nothing.
 *
 * @param {Env} env
 * @param {number} statusId
 * @param {Deploy} deploy
 * @returns {Promise<'stale' | 'delivered' | 'undelivered'>}
 */
async function recordDeploy(env, statusId, deploy) {
  const prev = await readState(env);
  if (prev.deployStatusId !== null && statusId <= prev.deployStatusId) return 'stale';
  const failing = deploy.state === 'failure' || deploy.state === 'error';
  const failures = prev.last.filter((line) => !line.startsWith(DEPLOY_LINE));
  if (failing) failures.push(deployLine(deploy));
  const now = new Date().toISOString();
  console.log(
    JSON.stringify({
      job: 'deploy-webhook',
      state: deploy.state,
      sha: deploy.sha,
      at: now,
    })
  );
  const delivered = await settle(env, prev, failures, now, {
    deploy: failing ? deploy : undefined,
    deployStatusId: statusId,
  });
  return delivered ? 'delivered' : 'undelivered';
}

/**
 * The body as bytes, or null once it grows past `limit`, whatever
 * content-length claimed.
 *
 * @param {Request} request
 * @param {number} limit
 */
async function readCapped(request, limit) {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** @param {number} status @param {string} text */
function reply(status, text) {
  return new Response(text, { status });
}

const DEPLOY_LINE = 'deploy: ';
const DEPLOY_SKIPPED = Symbol('deploy check skipped');

/**
 * The stored failing line for a deploy. Its format is part of the stored
 * state, so a change here must keep old lines recognisable by DEPLOY_LINE.
 *
 * @param {Deploy} deploy
 */
function deployLine(deploy) {
  return `${DEPLOY_LINE}latest Production deployment ${deploy.state} (${deploy.sha.slice(0, 7)})`;
}

/**
 * The latest Production deployment on GitHub, as a Deploy when its newest
 * status is `failure` or `error`, else null. A failed build leaves the
 * previous deploy serving, so the route probes cannot see it. Anything but a
 * 200 from GitHub returns DEPLOY_SKIPPED: its rate limit is not the site
 * failing, and not proof the deploy recovered either.
 *
 * @param {Env} env
 * @returns {Promise<Deploy | null | typeof DEPLOY_SKIPPED>}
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
    const logUrl = status.log_url || status.target_url;
    return {
      sha: String(deployment.sha),
      state: status.state,
      logUrl: typeof logUrl === 'string' ? logUrl : null,
    };
  } catch (err) {
    console.warn(`deploy check skipped: ${message(err)}`);
    return DEPLOY_SKIPPED;
  }
}

/**
 * The stored health state, normalised. Key order matches what `settle`
 * builds, so the two compare as JSON.
 *
 * @param {Env} env
 * @returns {Promise<State>}
 */
async function readState(env) {
  /** @type {State} */
  const empty = { failing: false, since: null, last: [], deployStatusId: null };
  try {
    const obj = await env.BACKUPS.get(STATE_KEY);
    if (!obj) return empty;
    const parsed = await obj.json();
    return {
      failing: Boolean(parsed.failing),
      since: typeof parsed.since === 'string' ? parsed.since : null,
      last: Array.isArray(parsed.last)
        ? parsed.last.filter((line) => typeof line === 'string')
        : [],
      deployStatusId: Number.isSafeInteger(parsed.deployStatusId)
        ? parsed.deployStatusId
        : null,
    };
  } catch {
    return empty;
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

/** An error's name when it is a plain identifier, else `unknown`. */
function errorName(err) {
  const name = err instanceof Error ? err.name : '';
  return ERROR_NAME.test(name) ? name : 'unknown';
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
 * @property {string} [DIARY_URL]  diary origin; unset skips its backup and probe
 * @property {string} [DIARY_BACKUP_TOKEN] secret, the diary's backup bearer token
 * @property {string} [DIARY_MIRROR] `1` when the diary copies its files to a
 *   second store each night (site.config diaryMirror); its failures then mail
 * @property {string} [GITHUB_WEBHOOK_SECRET] secret, shared with the repo's
 *   `deployment_status` webhook; without it `POST /github` answers 503
 */

/**
 * @typedef {object} Deploy
 * @property {string} sha       full commit sha
 * @property {string} state     `failure`, `error` or `success`
 * @property {string | null} logUrl build log, when GitHub has one
 */

/**
 * @typedef {object} State  `health/state.json` in the backup bucket
 * @property {boolean} failing
 * @property {string | null} since  when the current failure started
 * @property {string[]} last        the failing lines, route and deploy
 * @property {number | null} deployStatusId newest webhook status applied
 */
