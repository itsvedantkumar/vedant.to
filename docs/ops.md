# Ops

Scheduled jobs and the deploy alert run on a Cloudflare Worker, `ops/worker/index.mjs`.
GitHub Actions is not used.

## What runs where

| Job          | Where                                         | Schedule                                  | Does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------ | --------------------------------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Backup       | `ops/worker/index.mjs`, `runBackup`           | daily 03:17 UTC                           | Fetches the tarball of `main` from `codeload.github.com`, writes it to the private backup bucket as `backups/repo-YYYY-MM-DD.tar.gz`, prunes copies older than 30 days (only after today's copy is stored, and never below the newest 7), and mirrors the public asset bucket into `r2-assets/` in the same bucket.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Health       | `ops/worker/index.mjs`, `runHealth`           | 00:20, 06:20, 12:20, 18:20 UTC            | Probes `/`, `/blog`, `/rss.xml`, `/feed.json`, `/sitemap.xml`, `/robots.txt`, checks the homepage response contains the site name, fetches the diary host's `/` (when `DIARY_URL` is set: 200 with an `x-robots-tag` containing `noindex`, redirects not followed), and reads the newest status of the latest `Production` deployment from the GitHub Deployments API. Emails once through Resend when it starts failing, once when it recovers. State lives at `health/state.json` in the backup bucket.                                                                                                                                                                                                                                                                                           |
| Deploy alert | `ops/worker/index.mjs`, `POST /github`        | on every GitHub `deployment_status` event | Receives the repo's webhook. A signed `failure` or `error` status of a `Production` deployment emails within a minute; the next `success` sends the recovery mail. Shares `health/state.json` with the health check, so one failure is never mailed twice.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Image sync   | `scripts/sync-images-to-r2.mjs`, Vercel build | every build                               | Refuses any file under `public/images/{posts,daily}/` that is not a PNG, JPEG, WebP or GIF image (by content), before uploading anything. Then converts PNG and JPEG to upright WebP and checks each object on the public asset host first, without credentials: one whose `ETag` equals the md5 of the converted file is skipped, so an unchanged image never needs the R2 key and a dead key cannot block a save that adds no image. Only the rest go to R2 (skipped there too when the `contenthash` metadata or `ETag` matches, else uploaded under `i/`). A failed public check falls through to R2. Preview builds without `R2_*` credentials do a dry run (check and convert, no upload); production fails when an image needs uploading and the `R2_*` credentials are missing or rejected. |
| IndexNow     | `scripts/indexnow.mjs`, npm `postbuild`       | every production build                    | Pings IndexNow with every public URL. Runs only when `VERCEL_ENV=production` (or `INDEXNOW_FORCE=1`), so local and preview builds skip it. The key is whichever `public/<32 hex>.txt` file exists.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Link check   | `npm run links`                               | manual                                    | Runs `lychee` (`brew install lychee`) over `content/**/*.mdoc` and README.md.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

What the backup does not cover: the whisper bucket (`WHISPER_BUCKET_NAME`). Reader messages
exist only there and in the notification mail.

The diary ([docs/diary.md](diary.md)) rides on the same Worker. The backup run, after the repo
tarball, calls `POST <DIARY_URL>/api/diary/backup` with `DIARY_BACKUP_TOKEN`; the app writes
the encrypted export to `backups/diary-YYYY-MM-DD.json` and the Worker prunes those by the
same rule (newest 7 always kept). A non-200 is a failure line (`diary: HTTP <status>`) and
one alert. When the backup was stored and `DIARY_MIRROR` is `1` (from `diaryMirror` in
`site.config.mjs`), the run then calls `POST <DIARY_URL>/api/diary/mirror` to copy the export
and every entry file to Backblaze B2, repeating while files are pending and some were copied,
at most 5 calls of 70 s (see [Second copy](diary.md#second-copy)). The health run fetches the diary host's `/` without following redirects and fails
unless it is 200 with an `x-robots-tag` containing `noindex`. Unset `DIARY_URL` skips both;
an unset token skips only the backup.

## Limits

The Worker runs on Cloudflare's free plan: 50 subrequests and 10 ms CPU per invocation.
Every fetch and every R2 read, write, list page or delete is a subrequest, so the backup run
counts them (`SUBREQUEST_LIMIT` in `ops/worker/index.mjs`). Bucket listings follow R2's
cursor 1,000 keys a page; the asset mirror then copies changed objects (a get and a put each)
until the budget is spent, and logs how many are left as `mirrorPending`. A large batch of
changed assets converges over a few days instead of failing in one run. A listing that cannot
finish inside the budget stops, and the run reports it as a failure and emails. The tarball
fetch is capped at 100 MB (`MAX_TARBALL_BYTES`).

## Alerts

Both jobs email through Resend. A health alert counts as sent only when Resend accepts it:
if the send fails, or `RESEND_API_KEY` is unset, the stored state stays as it was and the next
run tries again, so a broken mail setup repeats the attempt every six hours rather than
losing the alert.

The health run reads
`GET api.github.com/repos/<repo>/deployments?environment=Production&per_page=1` and then that
deployment's `/statuses?per_page=1`, unauthenticated. A newest status of `failure` or `error`
is a failing line (`deploy: latest Production deployment failure (<sha>)`): a failed build
leaves the previous deploy serving, so the route probes alone stay green. Any other answer
from GitHub (rate limit, outage) skips the check rather than failing it. A new deploy that is
still building counts as recovered.

The same deploy line arrives within a minute through GitHub's `deployment_status` webhook,
which posts to `https://<worker>.<account subdomain>.workers.dev/github`. The Worker answers:

| Request                                                                                         | Answer |
| ----------------------------------------------------------------------------------------------- | ------ |
| `GITHUB_WEBHOOK_SECRET` not set                                                                 | 503    |
| `x-hub-signature-256` missing or malformed (checked before the body is read)                    | 401    |
| `content-length` missing, zero or over 262,144 bytes, or a body longer than that                | 413    |
| signature is not the HMAC-SHA256 of the body with the secret                                    | 401    |
| `ping`                                                                                          | 200    |
| any other event, another repo, a non-`Production` environment, a pending/queued state           | 202    |
| body is not JSON                                                                                | 400    |
| deployment sha is not 40 hex characters, or `deployment_status.id` is not a positive integer    | 400    |
| `deployment_status.id` not newer than the newest one applied (a replay or out-of-order arrival) | 202    |
| `failure`, `error` or `success` of a `Production` deployment of this repo                       | 200    |
| the alert that change needed was not accepted by Resend                                         | 500    |

The 6-hourly poll stays as the backstop when a delivery is lost. The two share
`health/state.json`: every change to the failing lines is stored, mails go out when the site
starts failing, when it recovers, and once for each newly failed deploy (by commit), so a
failure is mailed once whichever sees it first and a repeated delivery sends nothing. The
state also keeps `deployStatusId`, the newest `deployment_status.id` applied; GitHub's
signature covers only the body, so an old signed delivery replayed later, or one arriving
out of order, is answered 202 and changes nothing. After a 500 nothing is stored, so the next
health run retries the alert; redelivering that same delivery from the webhook's page in the
repo settings works too, while redelivering an older one is ignored.

When every failing line is a deploy line, the mail is written for the site owner rather
than an operator: subject `[<host>] your latest change did not go live`, a sentence saying
the live site still shows the previous version, the failed commit's link, the build log
when GitHub has one and it is an https link on `vercel.com` or a `*.vercel.app` host (any
other URL in the payload is left out), and what to do (forward the mail to a coding agent, or undo the last
CMS change and save again). A failed deploy together with a failing route keeps the
`health check failing` wording with every line listed.

The mirror adds these failure lines, each with the one backup-failed mail: `diary mirror: HTTP <status>`
(the body is never read), `diary mirror: bad response` (counts that are not non-negative
integers), `diary mirror: <error name>` (the call itself threw, for example a timeout) and
`diary mirror: <n> files not copied (<error>)` (pending or failed files after the last call;
the bracket holds an error name only when it is a plain name; `UnexpectedExport` means B2
holds an export dated after R2's newest, which only a leaked write key can put there). With
`DIARY_MIRROR=1` a missing or broken mirror config is a failure line, never silence: the
route's 503 gives `HTTP 503`, and a Worker without `DIARY_BACKUP_TOKEN` or `DIARY_URL` gives
`diary mirror: not configured`. A fork without Backblaze sets `diaryMirror: false`.

Pruning never runs on a day the snapshot failed, so a fetch that keeps failing cannot age every
copy out; the backup-failed email fires instead.

PostHog has its own alert, made by `scripts/posthog-setup.mjs`: `No page views in a day`
emails the PostHog account owner when a day passes with no page view, which means capture
broke. Switch it off by setting the alert's `enabled` to `false` in PostHog. The same script
adds the `Filter Bot Events` transformation; switch that off by setting its `enabled` to
`false` (Data pipelines → Transformations). Events it already dropped are gone.

## Deploy

```sh
R2_BUCKET_NAME=<assets bucket> R2_BACKUP_BUCKET_NAME=<backup bucket> npm run ops:deploy
```

This runs `scripts/ops-deploy.mjs`, which reads `site.config.mjs` for the site's identity
(URL, host, name, GitHub repo, alert sender and recipient), takes the two bucket names from
the environment, writes `ops/worker/wrangler.generated.jsonc` (gitignored, so no identity
is checked in), and deploys it with `npx --yes wrangler@4.169.1 deploy` (an exact pin: wrangler
runs with the Cloudflare API token in its environment). The backup bucket must differ
from the assets bucket; the script refuses to deploy otherwise.

Three secrets have to be set once, by hand, so they never touch argv or the generated config:

```sh
npx --yes wrangler@4.169.1 secret put RESEND_API_KEY --config ops/worker/wrangler.generated.jsonc
npx --yes wrangler@4.169.1 secret put GITHUB_WEBHOOK_SECRET --config ops/worker/wrangler.generated.jsonc
npx --yes wrangler@4.169.1 secret put DIARY_BACKUP_TOKEN --config ops/worker/wrangler.generated.jsonc
```

`DIARY_BACKUP_TOKEN` must equal the Vercel Production value of the same name; without it the
diary backup is skipped.

`GITHUB_WEBHOOK_SECRET` is a random value (`openssl rand -hex 32`) that must equal the secret
of the repo's webhook. Create the webhook once, in the repo settings or with
`gh api repos/<owner>/<repo>/hooks`: payload URL `https://<worker>.<account subdomain>.workers.dev/github`,
content type `application/json`, the same secret, only the "Deployment statuses" event. The
Worker is deployed with `workers_dev: true` for this URL; the account subdomain is shown by
`GET /accounts/<account id>/workers/subdomain` in the Cloudflare API. GitHub's ping on
creation should show a 200 under the webhook's recent deliveries.

`ALERT_TO` is not a secret. It comes from `site.email.securityContact` in `site.config.mjs`
and is baked into the generated config on every deploy, alongside `ALERT_FROM`.

## Run it by hand

```sh
npx --yes wrangler@4.169.1 dev --config ops/worker/wrangler.generated.jsonc --test-scheduled
```

Then, in another terminal, fire the cron you want to test:

```sh
curl 'http://localhost:8787/__scheduled?cron=17+3+*+*+*'   # backup
curl 'http://localhost:8787/__scheduled?cron=20+*/6+*+*+*' # health
```

`/__scheduled` is answered by `wrangler dev` itself; the Worker's own `fetch()` serves only
`POST /github`.

## Logs

```sh
npx --yes wrangler@4.169.1 tail --config ops/worker/wrangler.generated.jsonc
```

Each run logs one JSON line, `{"job": "backup", ...}`, `{"job": "health", ...}` or, per
accepted webhook delivery, `{"job": "deploy-webhook", ...}`, with enough in it to see what
happened without re-running the job: bytes written, objects pruned, mirrored and still
pending, which checks failed, or which deploy state arrived. The backup line's `diaryMirror`
is `"not configured"` when the switch is off, else `{ files, copied, bytes, pending, failed,
calls }`; a clean night shows `"pending":0` and an empty `failures`.

## Secrets

App secrets live in Vercel env, set for Production only. Preview has only build
placeholders for `KEYSTATIC_GITHUB_CLIENT_ID`, `KEYSTATIC_GITHUB_CLIENT_SECRET` and
`KEYSTATIC_SECRET`. Rotate one from the repo root, linked once with
`npx --yes vercel@59.11.0 link --yes --project <project>` (writes the gitignored `.vercel/`):

```sh
npx --yes vercel@59.11.0 env rm NAME production -y
openssl rand -hex 32 | tr -d '\n' | npx --yes vercel@59.11.0 env add NAME production --sensitive
npx --yes vercel@59.11.0 redeploy <production deployment url>
```

A sensitive value cannot be read back from Vercel; keep any value you will need again (the
whisper quiz, the redacted-lines map) in the `secrets` catalog. The ops Worker's secrets are
`RESEND_API_KEY`, `GITHUB_WEBHOOK_SECRET` and `DIARY_BACKUP_TOKEN` (see [Deploy](#deploy)).
`DIARY_BACKUP_TOKEN` must equal the Vercel Production value of the same name.

`PROXYCHECK_API_KEY` serves two things: the whisper form's VPN check and the analytics
page's network lookups ([visitors.md](visitors.md)). The analytics side is capped at 200
lookups a load and 600 a UTC day, leaving 400 of the free 1,000 a day for the whisper form.
Without the key both run keyless under the same caps.

The diary's second copy adds five Vercel Production variables: `DIARY_MIRROR_ENDPOINT`,
`DIARY_MIRROR_REGION`, `DIARY_MIRROR_BUCKET`, `DIARY_MIRROR_KEY_ID` and
`DIARY_MIRROR_APPLICATION_KEY` (the last two are the add-only key, catalog entries
`vedant-to-diary-mirror-key-id` and `vedant-to-diary-mirror-application-key`). The Mac's read
key is `vedant-to-diary-mirror-read-key-id` and `vedant-to-diary-mirror-read-application-key`.
`scripts/diary-mirror-setup.mjs` makes both keys. Rotate the site's key like any app secret
above. The three plain values are endpoint `https://s3.us-east-005.backblazeb2.com`, region
`us-east-005` and bucket `diary-mirror-5f06b4cd`; the pull script needs them too. The
Backblaze sign-in is the alert inbox, password `backblaze-account-password` in the catalog,
plus a code Backblaze emails at each sign-in. The master application key was regenerated after
setup and its new value never saved, so deleting takes that sign-in.

## Redacted lines (/sidequests)

Password-gated bullets are served by `POST /api/redact`. The ciphertext lives
only in the `REDACTED_LINES` env var (Vercel, production, sensitive), never in
the repo or the page, so there is nothing to brute force offline. scrypt
(128 MiB per guess) plus Upstash rate limits (5 attempts per IP per hour,
60 site-wide, spent atomically before the key derivation) bound online guessing; without
Redis the route answers 503 in production.

Add or rotate a line, from the linked repo root. `read -s` keeps the password and the
current map out of shell history; `read` keeps the plaintext out of it too.

```sh
read -rs REDACT_PASSWORD && export REDACT_PASSWORD # the gate password
read -rs REDACTED_LINES && export REDACTED_LINES   # current map (catalog: vedant-to-redacted-lines); empty for the first line
read -r TEXT                                       # the line's plaintext
lines=$(node scripts/redact.mjs <id> "$TEXT")
npx --yes vercel@59.11.0 env rm REDACTED_LINES production -y
printf '%s' "$lines" | npx --yes vercel@59.11.0 env add REDACTED_LINES production --sensitive
npx --yes vercel@59.11.0 redeploy <production deployment url>
printf '%s\n' "$lines"                             # store this map in the catalog under the same name
unset REDACT_PASSWORD REDACTED_LINES TEXT lines
```

`<id>` matches `[a-z0-9-]{1,64}`. The script merges into the existing map and refuses a
malformed one rather than drop its lines.

The password and the current map are in the `secrets` catalog as `vedant-to-redact-password`
and `vedant-to-redacted-lines`. A lost map is rebuilt from the live site: one right password
on `POST /api/redact` returns every line, which are then sealed again.

The page references a line by id: `<Redacted id="birthday" />`. One password
covers every line: a correct guess returns all of them, so the password is only
ever typed once. The lines the reader did not click keep their strip and read
`click to read` instead of `click to unlock`, opening on a click with no second
prompt. A wrong guess still costs exactly one key derivation, so this cannot be
used to amplify load.

## Legacy archive Worker (old site)

The site that preceded this one was built in Framer. It is preserved verbatim at
`site.legacyUrl` by a second Cloudflare Worker, `legacy/worker/index.mjs`, deployed as
`<site-host>-legacy`. It shares nothing with the Next.js app. It has its own Worker, its own
domain, and its own copy of every asset, and Framer is not in the serving path at all. The
Worker redirects `http:` to `https:` and sends `x-robots-tag: noindex, nofollow`.

| Piece          | Where                      | Notes                                                                         |
| -------------- | -------------------------- | ----------------------------------------------------------------------------- |
| Rewritten HTML | `legacy/site/**` (tracked) | One file per route, served by the Worker's static-assets binding.             |
| Framer runtime | R2, `fr-mirr/` prefix      | JS chunks, fonts, images, CMS blobs. Built into `legacy/assets/`, gitignored. |
| Worker         | `legacy/worker/index.mjs`  | Static assets + R2 reads + the `?range=` slicing below.                       |

### Rebuild and deploy

```sh
npm run legacy:mirror                          # re-fetch, rewrite, write legacy/
R2_BUCKET_NAME=<assets bucket> npm run legacy:upload
R2_BUCKET_NAME=<assets bucket> npm run legacy:deploy
npm run legacy:verify                        # against the deployed origin
```

`legacy:deploy` binds the archive's hostname to the Worker when `CLOUDFLARE_API_TOKEN` is set;
otherwise bind it by hand under Workers > Settings > Domains & Routes.

`legacy:verify` is the acceptance test, and it runs against the live origin rather than
`legacy/` on disk, because the failures worth catching are the ones the deploy introduces: a
stale page, an asset that never got uploaded, a missing header. It checks that every route
answers 200 with exactly the bytes in `legacy/site`, the `noindex` header and a CSP with
`script-src 'none'`, that every image, font and audio file a page loads from the archive
answers 200, and that `robots.txt` and the 404 behave. `tests/legacy-archive.test.ts` covers
the pages themselves on disk.

`legacy:upload` goes through `wrangler r2 object put`, not the S3 client
`scripts/sync-images-to-r2.mjs` uses, so it needs only the Cloudflare API token. It skips a
file whose hash is unchanged in `legacy/assets-manifest.json`; pass `--force` if the bucket
and the manifest ever disagree. That manifest is gitignored, like `legacy/assets/` itself, so
a fresh clone starts with neither and `legacy:mirror` rebuilds both.

`legacy:mirror` drives a headless browser (`npx agent-browser`) over every route to discover
assets, because Framer builds some URLs at runtime that appear in no file you can fetch. It
caches that list in `legacy/runtime-assets.txt`, so `npm run legacy:mirror -- --no-runtime`
reuses it and skips the slow pass.

### The things that will bite you

**`?range=` is not HTTP Range.** Framer's CMS reader fetches slices of a binary `.framercms`
blob with its own query parameter and rejects anything that is not a `200` whose body is
exactly the concatenated slices:

```js
if (res.status !== 200) throw Error(...)
if (bytes.length !== expectedTotal) throw Error(...)
```

R2's native range support answers `206`, so it cannot serve these directly. The Worker reads
the whole object and slices it instead. A blank blog or poetry page almost always means this
broke. Check that `GET /fr-mirr/cms/.../<name>-indexes-default-0.framercms?range=6159-8792`
returns 200 with exactly 2634 bytes.

**Mirrored URLs must keep their byte length.** Those blobs address themselves by absolute
byte offset, and they contain asset URLs. Rewriting `https://framerusercontent.com/` to
anything of a different length shifts every offset after it and the archive renders blank.
The replacement is `<legacyUrl>/fr-mirr/`, which is 30 bytes, the same as the original.
`scripts/legacy-mirror.mjs` asserts this and refuses to run otherwise. Changing `legacyUrl`
in `site.config.mjs` means changing the `fr-mirr` segment to compensate.

**Some Framer requests exist in no file.** `script_main.*.mjs` imports Framer's on-page
editor bar (`framer.com/edit/init.mjs`), which loads icon components straight from
`framerusercontent.com`. `scripts/legacy-mirror.mjs` swaps that import for a `data:` URL
exporting a no-op `createEditorBar`. Since `scripts/legacy-static.mjs` baked the runtime out,
no archive page runs a script, and the Worker's page CSP (`script-src 'none'`) keeps it so.

**Re-mirroring is not enough on its own; the edge has to be told.** Framer hash-names each
file after its own content, the mirror rewrites that content under the same name, and the
Worker serves it with `max-age=31536000, immutable`. A fix therefore sits in R2 while the
edge keeps serving the pre-fix bytes. `scripts/legacy-deploy.mjs` sets `MIRROR_VERSION` to a
digest of `legacy/assets-manifest.json`, and the Worker folds it into its `caches.default`
key, so a deploy after a re-mirror invalidates exactly what changed.

### The archive's forms

There are none: `scripts/legacy-static.mjs` removes them, and the page CSP sets
`form-action 'none'`. `/api/whisper` accepts the main site's origin only.
