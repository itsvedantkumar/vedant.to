#!/usr/bin/env node
// Deploy ops/worker to Cloudflare with a generated wrangler config.
//
// The checked-in Worker carries no identity: site name, host, repo and alert
// sender come from site.config.mjs, bucket names from the environment. That
// keeps `scripts/check-identity.mjs` honest and lets a fork deploy its own
// copy by editing one file.
//
// Usage:
//   R2_BUCKET_NAME=<assets> R2_BACKUP_BUCKET_NAME=<backups> npm run ops:deploy
// One-time secrets (prompted, never on argv):
//   npx --yes wrangler@4.169.1 secret put RESEND_API_KEY --config ops/worker/wrangler.generated.jsonc
//   npx --yes wrangler@4.169.1 secret put GITHUB_WEBHOOK_SECRET --config ops/worker/wrangler.generated.jsonc
//   npx --yes wrangler@4.169.1 secret put DIARY_BACKUP_TOKEN --config ops/worker/wrangler.generated.jsonc
// The second must equal the secret of the repo's `deployment_status` webhook,
// which points at https://<worker>.<account subdomain>.workers.dev/github.
// The third must equal the diary deployment's DIARY_BACKUP_TOKEN; without it
// the nightly run skips the diary backup.

import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { site, siteHost } from '../site.config.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const assets = process.env.R2_BUCKET_NAME;
const backups = process.env.R2_BACKUP_BUCKET_NAME;
if (!assets || !backups) {
  console.error('ops-deploy: set R2_BUCKET_NAME and R2_BACKUP_BUCKET_NAME');
  process.exit(2);
}
if (assets === backups) {
  console.error('ops-deploy: backup bucket must differ from the assets bucket');
  process.exit(2);
}

const config = {
  name: `${siteHost.replace(/\./g, '-')}-ops`,
  main: resolve(root, 'ops/worker/index.mjs'),
  compatibility_date: '2026-08-01',
  // GitHub needs a public URL to deliver the deploy webhook to `POST /github`.
  // workers.dev gives one with no zone or route to manage; the Worker verifies
  // each delivery's signature and answers 404 to everything else.
  workers_dev: true,
  // Version and preview URLs would expose other uploaded versions, with the same secrets.
  preview_urls: false,
  observability: { enabled: true },
  triggers: { crons: ['17 3 * * *', '20 */6 * * *'] },
  r2_buckets: [
    { binding: 'ASSETS', bucket_name: assets },
    { binding: 'BACKUPS', bucket_name: backups },
  ],
  vars: {
    SITE_URL: site.url,
    DIARY_URL: site.diaryUrl,
    DIARY_MIRROR: site.diaryMirror ? '1' : '0',
    SITE_HOST: siteHost,
    SITE_NAME: site.name,
    REPO: `${site.github.owner}/${site.github.repo}`,
    BRANCH: 'main',
    ALERT_FROM: site.email.security,
    ALERT_TO: site.email.securityContact,
  },
};

const out = resolve(root, 'ops/worker/wrangler.generated.jsonc');
writeFileSync(out, JSON.stringify(config, null, 2) + '\n');

// Exact pin: wrangler runs with the Cloudflare API token in its environment.
const args = [
  '--yes',
  'wrangler@4.169.1',
  'deploy',
  '--config',
  out,
  ...process.argv.slice(2),
];
const res = spawnSync('npx', args, { stdio: 'inherit', cwd: root });
process.exit(res.status ?? 1);
