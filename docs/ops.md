# Ops

Scheduled jobs run on a Cloudflare Worker, `ops/worker/index.mjs`. GitHub Actions is not
used.

## What runs where

| Job        | Where                                         | Schedule                       | Does                                                                                                                                                                                                                                                                                                                                                                     |
| ---------- | --------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Backup     | `ops/worker/index.mjs`, `runBackup`           | daily 03:17 UTC                | Fetches the tarball of `main` from `codeload.github.com`, writes it to the private backup bucket as `backups/repo-YYYY-MM-DD.tar.gz`, prunes copies older than 30 days (only after today's copy is stored, and never below the newest 7), and mirrors the public asset bucket into `r2-assets/` in the same bucket.                                                      |
| Health     | `ops/worker/index.mjs`, `runHealth`           | 00:20, 06:20, 12:20, 18:20 UTC | Probes `/`, `/blog`, `/rss.xml`, `/feed.json`, `/sitemap.xml`, `/robots.txt`, checks the homepage response contains the site name, and reads the newest status of the latest `Production` deployment from the GitHub Deployments API. Emails once through Resend when it starts failing, once when it recovers. State lives at `health/state.json` in the backup bucket. |
| Image sync | `scripts/sync-images-to-r2.mjs`, Vercel build | every production build         | Converts `public/images/{posts,daily}/` to WebP and uploads what R2 lacks under `i/`. Skips on preview builds; fails the build when production has images but no `R2_*` credentials.                                                                                                                                                                                     |
| IndexNow   | `scripts/indexnow.mjs`, npm `postbuild`       | every production build         | Pings IndexNow with every public URL. Runs only when `VERCEL_ENV=production` (or `INDEXNOW_FORCE=1`), so local and preview builds skip it. The key is whichever `public/<32 hex>.txt` file exists.                                                                                                                                                                       |
| Link check | `npm run links`                               | manual                         | Runs `lychee` (`brew install lychee`) over `content/**/*.mdoc` and README.md.                                                                                                                                                                                                                                                                                            |

What the backup does not cover: the whisper bucket (`WHISPER_BUCKET_NAME`). Reader messages
exist only there and in the notification mail.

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

Pruning never runs on a day the snapshot failed, so a fetch that keeps failing cannot age every
copy out; the backup-failed email fires instead.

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

One secret has to be set once, by hand, so it never touches argv or the generated config:

```sh
npx --yes wrangler@4.169.1 secret put RESEND_API_KEY --config ops/worker/wrangler.generated.jsonc
```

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

The Worker has no route of its own; `fetch()` only exists to answer `--test-scheduled`.

## Logs

```sh
npx --yes wrangler@4.169.1 tail --config ops/worker/wrangler.generated.jsonc
```

Each run logs one JSON line, `{"job": "backup", ...}` or `{"job": "health", ...}`, with
enough in it to see what happened without re-running the job: bytes written, objects pruned,
mirrored and still pending, or which checks failed.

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
whisper quiz, the redacted-lines map) in a password manager. The ops Worker's only secret is
`RESEND_API_KEY` (see [Deploy](#deploy)).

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
read -rs REDACTED_LINES && export REDACTED_LINES   # current map from the password manager; empty for the first line
read -r TEXT                                       # the line's plaintext
lines=$(node scripts/redact.mjs <id> "$TEXT")
npx --yes vercel@59.11.0 env rm REDACTED_LINES production -y
printf '%s' "$lines" | npx --yes vercel@59.11.0 env add REDACTED_LINES production --sensitive
npx --yes vercel@59.11.0 redeploy <production deployment url>
printf '%s\n' "$lines"                             # store this map in the password manager
unset REDACT_PASSWORD REDACTED_LINES TEXT lines
```

`<id>` matches `[a-z0-9-]{1,64}`. The script merges into the existing map and refuses a
malformed one rather than drop its lines.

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
npm run legacy:verify -- --runtime          # against the deployed origin
```

`legacy:deploy` binds the archive's hostname to the Worker when `CLOUDFLARE_API_TOKEN` is set;
otherwise bind it by hand under Workers > Settings > Domains & Routes.

`legacy:verify` is the acceptance test, and it runs against the live origin rather than
`legacy/` on disk, because the failures worth catching are the ones the Worker introduces: a
mirror key that never got uploaded, a `?range=` answer of the wrong length, a page that still
reaches Framer once hydrated. The static pass checks every route for a 200, the `noindex`
meta and header, and any third-party host; then it checks a real CMS blob byte for byte,
including the malformed-range 400s. `--runtime` adds the slow headless-browser pass, which is
the only one that can see a request made after hydration.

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
exporting a no-op `createEditorBar`, and swaps the `api.framer.com/forms/v1/` form action for
a dead path on our own origin. Only the network view catches this class of leak, which is
why `npm run legacy:verify -- --runtime` exists and why its request blocklist is wider than
its HTML one. `framer.com` has to stay legal in the markup (the hidden badge links to it)
while staying illegal on the wire.

**Re-mirroring is not enough on its own; the edge has to be told.** Framer hash-names each
file after its own content, the mirror rewrites that content under the same name, and the
Worker serves it with `max-age=31536000, immutable`. A fix therefore sits in R2 while the
edge keeps serving the pre-fix bytes. `scripts/legacy-deploy.mjs` sets `MIRROR_VERSION` to a
digest of `legacy/assets-manifest.json`, and the Worker folds it into its `caches.default`
key, so a deploy after a re-mirror invalidates exactly what changed.

### The archive's forms, and what that costs

The two Framer forms post to this site's `/api/whisper`. They have a single Message textarea
and nowhere to render the quiz question that endpoint normally asks, so tokens minted for
the legacy origin carry the sentinel quiz id `!legacy` and `POST` skips the quiz for them.
`!legacy` is reserved in `quizBankSchema` (`lib/env.ts`) so a real question can never collide
with it.

Be clear about the guarantee. `Origin` is unforgeable inside a browser and freely forged
everywhere else, and the archive's URL is public. That makes this CSRF protection, not
authentication. **Any scripted client can mint an `!legacy` token and skip the quiz.** The
HMAC only stops a token minted for one origin being replayed at the other. It does not make
the origin claim trustworthy. The quiz is this endpoint's real bot gate and this path does
not have one.

What bounds abuse on that path instead: the `whisper-legacy` limiter (2 per trusted IP per
24h) charged _on top of_ the normal `whisper` limiter (3/24h), the site-wide cap of 50
accepted messages a day, the VPN/datacenter block, the single-use token burn, the 3-second
minimum token age, the honeypot, and the message dedup. An unverifiable `trustedIp` is
refused outright in production on this path, unlike the gated one, because nothing else
would stand in its way. Ceiling: two whispers per real egress IP per day.

This is the tradeoff the owner accepted to keep the archive pixel-identical. If it stops
being enough, add a quiz field to the two forms in `scripts/legacy-mirror.mjs` and accept a
visibly different archive.
