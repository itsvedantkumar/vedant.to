# Deploy your own copy

Hand this file to your coding agent; it can do every step except the ones marked _you_.

Placeholders: `<your-domain>` is your site's apex host (say `example.com`), `<you>` your
GitHub user, `<repo>` your fork's name, `<project>` your Vercel project. Everything else
in angle brackets is a name you pick or a value a service gives you.

## What you get

| Part                        | Where                                       | Optional?                                                       |
| --------------------------- | ------------------------------------------- | --------------------------------------------------------------- |
| Blog, daily notes, quotes   | `app/(site)/`, `content/`                   | No. The core.                                                   |
| Back office (`admin.` host) | `app/dashboard/`, `docs/admin.md`           | No. The CMS at `/keystatic` and analytics.                      |
| CMS at `/keystatic`         | `keystatic.config.ts`, passkey gate         | No. Commits to `main` on GitHub in production.                  |
| `/whisper` (anonymous mail) | `app/(site)/whisper/`, `app/api/whisper/`   | Yes. Fails closed (503) until its variables are set.            |
| `/sidequests`, locked text  | `app/(site)/sidequests/`, `app/api/redact/` | Yes. Locked lines answer 503 until `REDACT_KEY` is set.         |
| Private diary               | `app/diary/`, `lib/diary/`, `diary.` host   | Partly. See [Known gaps](#known-gaps).                          |
| Ops Worker                  | `ops/worker/`                               | Recommended: daily backups, health checks, deploy-failure mail. |
| Legacy archive Worker       | `legacy/`, `legacy:*` scripts               | Yes, and it serves the original owner's old site: delete it.    |

To drop `/whisper` or `/sidequests` instead of leaving them closed, delete their route
folders above, `lib/whisper-quiz.ts` or `lib/redact*`, `lib/cms-redacted.mjs`,
`components/redacted.tsx`, `scripts/redact*.mjs` and their tests (`tests/whisper-*.test.ts`,
`tests/redact*.test.ts`), then run `npm run verify` and fix what it names (the `/sidequests`
link in `app/(site)/page.tsx`, `app/og/cards.ts`, the redacted block in `keystatic.config.ts`,
`lib/cms-fields.mjs` and `lib/renderers.tsx`). To drop the legacy archive, see
[Known gaps](#known-gaps).

## Prerequisites

- Node 24 (`.nvmrc`; `engines` is `24.x`) and npm.
- Accounts (_you_: sign-up, payment details, email verification):
  - **GitHub**, for the fork and the CMS's GitHub App.
  - **Vercel**, connected to that GitHub account. Hosts the app.
  - **Upstash**: one Redis database. Passkeys, sessions, rate limits, the diary.
  - **Cloudflare**: DNS for `<your-domain>`, R2 (three buckets), Workers (the ops Worker).
    R2 custom domains need the domain as a zone in the same Cloudflare account, so move
    the domain's nameservers to Cloudflare (_you_, at your registrar).
  - **Resend**: outgoing mail (alerts, whisper).
  - **PostHog** (optional): analytics.
- A device with a passkey (Touch ID, Face ID, Windows Hello or a hardware key). Diary
  passkeys need PRF support; iCloud Keychain passkeys have it.
- Optional, for the pre-push hook: `brew install gitleaks osv-scanner`.

## Steps

### 1. Fork and install

1. Fork the repo to `<you>/<repo>` (_you_, or `gh repo fork`). Keep the default branch
   named `main`: the CMS and the ops Worker write to and read `main`.
2. Clone it and install:

   ```sh
   nvm use
   npm ci
   cp .env.example .env.local
   ```

   `npm ci` also sets `core.hooksPath` to `.githooks/`, so every push runs
   `npm run verify` first.

### 2. Make it yours

1. Edit `site.config.mjs`. It is the only file in code that holds the name, domains,
   handles and emails; everything else derives from it. Rules:
   - `url` is `https://<your-domain>`; `assetsUrl` is `https://assets.<your-domain>`.
   - `diaryUrl` must be `https://diary.<your-domain>`: a subdomain of `url`, first label
     `diary` (`proxy.ts` spells it literally).
   - `adminUrl` must be `https://admin.<your-domain>`: a subdomain of `url` (CMS passkeys
     use `url`'s host as their relying party), first label `admin` (same reason).
   - `github` is `{ owner: '<you>', repo: '<repo>' }`.
   - An empty `social` handle drops that link. Every value must be at least three
     characters.
   - `email.security` and `email.whisper` are from-addresses: they must be on a domain
     verified in Resend. `email.securityContact` receives the ops alerts and is published
     in `/.well-known/security.txt`.
2. Run `npm run check`. `scripts/check-identity.mjs` fails on any copy of a
   `site.config.mjs` value hardcoded elsewhere in code, so a fork never keeps a stray
   domain or name.
3. Replace by hand what is not a string in `site.config.mjs`:
   - Icons: `app/icon.png`, `app/apple-icon.png`, `public/icon-192.png`.
   - The IndexNow key file `public/<32 hex>.txt`; the file holds its own name:

     ```sh
     git rm public/*.txt
     key=$(openssl rand -hex 16) && printf '%s' "$key" > "public/$key.txt"
     ```

   - `package.json` metadata (`name`, `author`), `LICENSE`, `SECURITY.md`.
   - Everything in `content/`. Keep at least one published post: the preview build's
     browser test opens the first one, and the health check probes `/blog`.
   - The prose of `app/(site)/sidequests/page.tsx`, the `/cal` redirect in
     `next.config.mjs` and `site.links` (see [Known gaps](#known-gaps)).
   - Optional: `README.md` and `docs/` still name the original domain in examples.
4. Make your own diary recovery key. Do this even if you won't use the diary: the
   committed public key belongs to the original owner, and a diary is wrapped to it at
   creation. The private half goes only to stdout; keep it out of the repo and the
   terminal:

   ```sh
   (umask 077; node scripts/diary-keygen.mjs --force > ~/diary-recovery.jwk)
   DIARY_RECOVERY_PRIVATE_KEY="$(cat ~/diary-recovery.jwk)" node scripts/diary-keygen.mjs --check
   ```

   `--check` prints `match`. Move `~/diary-recovery.jwk` into a password manager and
   delete the file (_you_). It opens every diary backup and cannot be rotated once the
   diary exists. The new public half is in `lib/diary/recovery-public-key.mjs`.

5. Commit and push (`npm run verify` runs in the hook).

### 3. Create the services

Pick names for three R2 buckets: `<assets-bucket>`, `<backup-bucket>`,
`<whisper-bucket>`. All three must differ: backups hold unpublished drafts and the
encrypted diary, and the assets bucket is public.

1. **Upstash** (_you_ to sign in): create a Redis database. Copy its REST URL and REST
   token.
2. **Cloudflare R2**:
   - Create the three buckets.
   - On `<assets-bucket>` add the custom domain `assets.<your-domain>`. Leave the other two
     private.
   - Create an R2 API token with Object Read & Write on the three buckets. It gives an
     access key ID and a secret access key. Note your account ID.
   - For `wrangler`: an API token from the "Edit Cloudflare Workers" template, used as
     `CLOUDFLARE_API_TOKEN` in the environment of the commands below.
3. **Resend**: add `<your-domain>` as a sending domain and add the DNS records it shows
   in Cloudflare. Create an API key with sending access.
4. **Keystatic GitHub App** (_you_, on github.com: Settings → Developer settings → GitHub
   Apps → New):
   - Homepage URL `https://admin.<your-domain>/keystatic`.
   - Callback URL `https://admin.<your-domain>/api/keystatic/github/oauth/callback`;
     tick "Request user authorization (OAuth) during installation". Keystatic sends the
     callback from the host it runs on, so this must be the admin host.
   - Repository permissions: Contents read and write, Metadata read, Pull requests read
     (what Keystatic's own app manifest asks for). No webhook.
   - Create it, generate a client secret, copy the client ID, the secret and the app's
     slug. Install the app on `<you>/<repo>` only.
5. **PostHog** (optional): copy the project's public token. The rewrites in
   `next.config.mjs` send to PostHog's US region.

### 4. Environment variables

`.env.example` lists every variable the code reads, with what it does
(`tests/env-example.test.ts` keeps it complete). Production values go in Vercel for
**Production only**, as sensitive. Generate each random secret separately:

```sh
openssl rand -hex 32
```

| Variable                                | Set where           | Needed for                                                           | Value                                                              |
| --------------------------------------- | ------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `KEYSTATIC_GITHUB_CLIENT_ID`            | Production, Preview | **Build**: the production build fails without it                     | GitHub App client ID. Preview: any placeholder.                    |
| `KEYSTATIC_GITHUB_CLIENT_SECRET`        | Production, Preview | **Build**                                                            | GitHub App client secret. Preview: any placeholder.                |
| `KEYSTATIC_SECRET`                      | Production, Preview | **Build**                                                            | `openssl rand -hex 32` (at least 32 characters), each environment. |
| `NEXT_PUBLIC_KEYSTATIC_GITHUB_APP_SLUG` | Production          | Optional: Keystatic's install prompt                                 | The GitHub App's slug.                                             |
| `KEYSTATIC_SESSION_SECRET`              | Production          | CMS and diary: `/keystatic` answers 503 without it                   | `openssl rand -hex 32`. Rotating it ends every session.            |
| `KEYSTATIC_ENROLL_TOKEN`                | Production          | Temporary: first passkey and recovery only (step 6)                  | `openssl rand -hex 32`. Remove after use.                          |
| `KEYSTATIC_ALERT_EMAIL`                 | Production          | Optional: where passkey-change alerts go                             | Your address. Falls back to `WHISPER_TO_EMAIL`.                    |
| `KEYSTATIC_RP_ID`                       | Leave unset         | Optional WebAuthn rpID override                                      | Defaults to the site host.                                         |
| `UPSTASH_REDIS_REST_URL`                | Production          | CMS passkeys, diary, whisper, redact (503 without it)                | Upstash REST URL.                                                  |
| `UPSTASH_REDIS_REST_TOKEN`              | Production          | As above                                                             | Upstash REST token.                                                |
| `RESEND_API_KEY`                        | Production          | Whisper mail, passkey alerts                                         | Resend API key. The ops Worker gets its own copy (step 8).         |
| `R2_ACCOUNT_ID`                         | Production          | **Build** (`images:sync` uploads CMS images), whisper, diary         | Cloudflare account ID.                                             |
| `R2_ACCESS_KEY_ID`                      | Production          | As above                                                             | R2 token access key ID.                                            |
| `R2_SECRET_ACCESS_KEY`                  | Production          | As above                                                             | R2 token secret.                                                   |
| `R2_BUCKET_NAME`                        | Production          | **Build** (`images:sync`); also `ops:deploy`, `legacy:*`             | `<assets-bucket>`                                                  |
| `R2_BACKUP_BUCKET_NAME`                 | Production          | Diary photos, audio and nightly diary export; also `ops:deploy`      | `<backup-bucket>`                                                  |
| `R2_ENDPOINT`                           | Never               | Tests only: the diary e2e's local fake                               | Unset.                                                             |
| `DIARY_BACKUP_TOKEN`                    | Production          | Nightly diary backup (the backup route answers 503 without it)       | `openssl rand -hex 32`. Same value as the ops Worker secret.       |
| `DIARY_MIRROR_ENDPOINT`                 | Production          | Optional: the diary's second copy on Backblaze B2 (step 9)           | The bucket's S3 endpoint, from `diary-mirror-setup.mjs`.           |
| `DIARY_MIRROR_REGION`                   | Production          | As above                                                             | The region the script prints.                                      |
| `DIARY_MIRROR_BUCKET`                   | Production          | As above                                                             | The bucket name.                                                   |
| `DIARY_MIRROR_KEY_ID`                   | Production          | As above                                                             | The add-only key's ID (`diary-mirror-write`).                      |
| `DIARY_MIRROR_APPLICATION_KEY`          | Production          | As above                                                             | That key's secret.                                                 |
| `WHISPER_TOKEN_SECRET`                  | Production          | `/whisper`                                                           | `openssl rand -hex 32`                                             |
| `WHISPER_QUIZ`                          | Production          | `/whisper` (503 if unset or malformed)                               | JSON, format in `.env.example`. Keep a copy in a password manager. |
| `WHISPER_BUCKET_NAME`                   | Production          | `/whisper` (503 without it). Not backed up.                          | `<whisper-bucket>`                                                 |
| `WHISPER_TO_EMAIL`                      | Production          | `/whisper`: where messages are mailed                                | Your address.                                                      |
| `PROXYCHECK_API_KEY`                    | Production          | Optional: VPN detection on `/whisper`                                | proxycheck.io key; unkeyed free tier without it.                   |
| `REDACT_KEY`                            | Production          | Redacted lines (503 without it)                                      | Made by `scripts/redact-keygen.mjs`; runbook in `docs/ops.md`.     |
| `NEXT_PUBLIC_POSTHOG_KEY`               | Production          | Optional analytics, inlined at build                                 | PostHog public token. Empty: no analytics.                         |
| `CLOUDFLARE_API_TOKEN`                  | Your shell          | `wrangler` (`ops:deploy`, secrets, `r2 object get`), `legacy:deploy` | Cloudflare API token.                                              |
| `LEGACY_SOURCE`, `LEGACY_ORIGIN`        | Your shell          | `legacy:mirror` / `legacy:verify` overrides                          | Unused once `legacy/` is gone.                                     |
| `INDEXNOW_FORCE`                        | Your shell          | Ping IndexNow from a non-production build                            | `1`                                                                |
| `DIARY_RECOVERY_PRIVATE_KEY`            | Your shell, per run | `diary-keygen.mjs --check`, `diary-recover.mjs`                      | The private JWK from step 2.4. Never in a file in the repo.        |

### 5. Vercel project

1. Import `<you>/<repo>` in Vercel (_you_: the GitHub authorization). Framework and build
   command come from `vercel.json`:

   ```sh
   npm run verify && npm run images:sync && npm run build && npm run e2e
   ```

   Node comes from `engines` (`24.x`). Production builds skip the browser test; preview
   builds run it, and that build is the `Vercel` status check on every pull request.

2. Link the CLI from the repo root (writes the gitignored `.vercel/`):

   ```sh
   npx --yes vercel@59.11.0 link --yes --project <project>
   ```

3. Add each Production variable from step 4 without putting it on argv:

   ```sh
   openssl rand -hex 32 | tr -d '\n' | npx --yes vercel@59.11.0 env add NAME production --sensitive
   printf '%s' "$VALUE" | npx --yes vercel@59.11.0 env add NAME production --sensitive
   ```

   Add the three Keystatic build placeholders for Preview too (dashboard → Settings →
   Environment Variables, or `env add NAME preview`).

4. Deploy: push to `main`, or `npx --yes vercel@59.11.0 redeploy <production deployment url>`
   after changing variables. Variables take effect only with a new deployment.

### 6. Domains and DNS

1. In the Vercel project add `<your-domain>`, `diary.<your-domain>` and
   `admin.<your-domain>`. All three are production hosts: the site answers only on the
   first (other hosts redirect to it), the diary only on the second, the back office
   (editor, analytics) only on the third. On the site host `/keystatic`,
   `/auth/keystatic` and `/dashboard` redirect to the admin host.
2. In Cloudflare DNS add the records Vercel shows for each, DNS only (not proxied).
3. `assets.<your-domain>` is the R2 custom domain from step 3.
4. Production sends HSTS with `includeSubDomains; preload`: every subdomain of
   `<your-domain>` must serve HTTPS.

### 7. First logins

1. **CMS passkey** (`docs/auth.md`, recovery runbook):
   1. Set `KEYSTATIC_ENROLL_TOKEN` for Production and redeploy.
   2. Open `https://admin.<your-domain>/auth/keystatic/enroll`, paste the token, name the device
      and add it (_you_: the passkey tap). Add a second device the same way.
   3. Remove `KEYSTATIC_ENROLL_TOKEN` and redeploy. Until that deploy is live the token
      still works.
      ```sh
      npx --yes vercel@59.11.0 env rm KEYSTATIC_ENROLL_TOKEN production -y
      ```
2. **Keystatic on GitHub**: open `https://admin.<your-domain>/keystatic`, unlock with the
   passkey, sign in with GitHub and approve the app (_you_). A save commits to `main` and
   Vercel deploys it.
3. **Diary** (`docs/diary.md`, "First setup"), after step 2.4 is deployed:
   1. Signed in to the CMS, open `https://admin.<your-domain>/auth/keystatic/diary` and choose
      `set up the diary passkey`.
   2. On the diary host, create the diary passkey and unlock (_you_). The first unlock
      creates the diary and wraps its key to your recovery key.
   3. To let an agent write: unlock, `agents` → `connect an agent`, paste the line it shows
      once into the agent.

### 8. Ops Worker

1. Deploy it (needs `CLOUDFLARE_API_TOKEN`). It reads `site.config.mjs`, writes the
   gitignored `ops/worker/wrangler.generated.jsonc` and deploys it as
   `<your-domain with dots as dashes>-ops`:

   ```sh
   R2_BUCKET_NAME=<assets-bucket> R2_BACKUP_BUCKET_NAME=<backup-bucket> npm run ops:deploy
   ```

2. Set its three secrets; each prompts for the value:

   ```sh
   npx --yes wrangler@4.169.1 secret put RESEND_API_KEY --config ops/worker/wrangler.generated.jsonc
   npx --yes wrangler@4.169.1 secret put GITHUB_WEBHOOK_SECRET --config ops/worker/wrangler.generated.jsonc
   npx --yes wrangler@4.169.1 secret put DIARY_BACKUP_TOKEN --config ops/worker/wrangler.generated.jsonc
   ```

   `GITHUB_WEBHOOK_SECRET` is a new `openssl rand -hex 32`. `DIARY_BACKUP_TOKEN` equals the
   Vercel Production value.

3. Add the repo webhook (repo Settings → Webhooks, or `gh api repos/<you>/<repo>/hooks`):
   payload URL `https://<worker>.<account subdomain>.workers.dev/github`, content type
   `application/json`, secret = `GITHUB_WEBHOOK_SECRET`, only the "Deployment statuses"
   event. The account subdomain is in the Cloudflare dashboard, or
   `GET /accounts/<account id>/workers/subdomain` in the Cloudflare API.

What it then does (`docs/ops.md`): at 03:17 UTC it backs up the repo tarball, the asset
bucket and the encrypted diary to `<backup-bucket>` (30 days, never fewer than 7); four
times a day it checks the site, the diary host and the latest Production deployment; a
failed Production deploy is mailed to `email.securityContact` within a minute. The
whisper bucket is not backed up. Restore steps are in `README.md`, "Recovery".

### 9. Optional

- `/whisper`: set its variables (step 4), redeploy.
- Redacted lines: the public key in the repo is the original owner's. Make your own with
  `REDACT_PASSWORD` set: `node scripts/redact-keygen.mjs --force`, commit
  `lib/redact-public-key.mjs`, set the printed value as `REDACT_KEY` (step 4) and keep a copy.
  Then add lines with the runbook in `docs/ops.md` ("Redacted lines").
- The diary's second copy on Backblaze B2: create a Backblaze account, generate its master
  application key, then run `node scripts/diary-mirror-setup.mjs <bucket-name> <out.env>` with
  `B2_MASTER_KEY_ID` and `B2_MASTER_APPLICATION_KEY` set. It makes the bucket and two keys (one
  adds files, one reads) and writes them to a new file outside any git checkout. Set the five
  `DIARY_MIRROR_*` variables (step 4) with the add-only key, redeploy, and keep the read key in
  your password manager. A fork that skips this sets `diaryMirror: false` in
  `site.config.mjs`, or the Worker mails a failure every night. Details: `docs/diary.md`,
  "Second copy".
- Branch protection on `main` requiring the `Vercel` check. The CMS commits straight to
  `main`, so leave admins out of enforcement.

## Verify it works

1. Locally: `npm run verify` passes. With Chrome installed, `npm run build && npm run e2e`.
2. The site:

   ```sh
   curl -sI https://<your-domain>/                           # 200
   curl -sI https://<your-domain>/rss.xml                    # 200
   curl -sI https://<your-domain>/keystatic                  # 308 -> https://admin.<your-domain>/keystatic
   curl -s https://<your-domain>/api/keystatic/x             # 404 {"error":"not found"}
   curl -sI https://admin.<your-domain>/keystatic            # 401, cache-control: no-store
   curl -sI -H 'Accept: text/html' https://admin.<your-domain>/
                                                             # 307 -> /auth/keystatic?next=%2Fdashboard
   curl -s https://admin.<your-domain>/api/keystatic/x       # 401 {"error":"unauthorized"}
   curl -sI https://admin.<your-domain>/blog                 # 404, x-robots-tag: noindex, nofollow
   curl -sI https://diary.<your-domain>/                     # 200, x-robots-tag: noindex
   curl -s https://diary.<your-domain>/api/diary/entries     # 401 {"error":"locked"}
   curl -s -o /dev/null -w '%{http_code}\n' https://<your-domain>/diary   # 404
   ```

   A 200 from any admin-host request above means the gate is down.

3. Open `https://admin.<your-domain>/keystatic`, unlock, edit a post, save (_you_). The commit
   appears on `main` and the deploy goes live.
4. Every image in a post loads from `https://assets.<your-domain>/i/`.
5. The repo webhook's ping shows 200 under its recent deliveries.
6. Ops Worker: `npx --yes wrangler@4.169.1 tail --config ops/worker/wrangler.generated.jsonc`
   shows a `{"job": "health", ...}` line at the next run; after 03:17 UTC
   `backups/repo-YYYY-MM-DD.tar.gz` and `backups/diary-YYYY-MM-DD.json` exist in
   `<backup-bucket>`.
7. `/whisper`, if enabled: send a message and receive the mail.

## Known gaps

Owner-specific or hard to switch off in code today; not handled by `site.config.mjs`:

- **`/cal` redirect**: `next.config.mjs` sends `/cal` to the original owner's booking
  link. Change or delete it.
- **`/sidequests` prose and `site.links`**: `app/(site)/sidequests/page.tsx` is the
  original owner's text, with `<Redacted line=…>` strips only that owner's key opens. `site.links.iafIndia` is read by
  name in `lib/constants.ts` (`IAF_PROFILE_URL`) and that page. Rewrite both or delete the
  page.
- **Legacy archive coupling**: removing `legacy/` also means removing
  `scripts/legacy-*.mjs`, `scripts/lib/legacy-content.mjs`, `tests/legacy-*.test.ts`, the
  `legacy:*` npm scripts and `'legacy/worker'` in `tests/env-example.test.ts`.
  `site.legacyUrl` stays required: `lib/legacy-redirects.mjs` still redirects `/poetry` to
  it, `LEGACY_RENAMES` there holds the original owner's old slugs, and the sidequests page
  links it. Run `npm run verify` after removing to find the rest.
- **The diary cannot be switched off**: `ops:deploy` always sets `DIARY_URL` from
  `site.diaryUrl`, and the health check fails unless the diary host answers 200 with
  `noindex`. Add the diary domain even if you never use it.
- **Diary recovery key**: the committed `lib/diary/recovery-public-key.mjs` is the original
  owner's until you run step 2.4. `docs/diary.md`'s recovery runbook uses the original
  owner's local secrets tool; run the same `wrangler` and `scripts/diary-recover.mjs`
  commands with `DIARY_RECOVERY_PRIVATE_KEY` from your password manager.
- **PostHog region**: the `/mx` rewrites in `next.config.mjs` and
  `app/mx/array/[token]/config/route.ts` point at PostHog's US hosts. An EU project needs
  them changed.
- **Prose**: `README.md`, `docs/` and `content/` are exempt from the identity check and
  still name the original owner and domain.
