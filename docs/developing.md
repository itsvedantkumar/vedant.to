# Developing

Next.js 16 (App Router), React 19, TypeScript,
Tailwind CSS 4, Keystatic as the CMS. Hosted on Vercel; Upstash Redis for rate limits and
passkey storage; Cloudflare R2 for images, whisper messages and backups; Resend for mail;
Cloudflare Workers for scheduled jobs and the old site's archive.

## Layout

| Path                         | What it is                                                         |
| ---------------------------- | ------------------------------------------------------------------ |
| `app/(site)/`                | Public pages                                                       |
| `app/api/`                   | Route handlers: passkey auth, Keystatic, whisper, redact           |
| `app/diary/`                 | The private diary's page (diary host only)                         |
| `app/api/diary/`             | The diary's API: unlock, entries, sealed files, agent link, backup |
| `components/diary/`          | The diary page: unlock, timeline, players, recorder                |
| `lib/diary/`                 | Diary storage, encryption, validation and the agent's MCP tools    |
| `app/og/`                    | OG cards, prerendered at build as static PNGs at `/og/<path>`      |
| `app/rss.xml/`, `feed.json/` | RSS 2.0 and JSON Feed                                              |
| `app/keystatic/`             | The CMS UI                                                         |
| `app/dashboard/`             | The back office home, analytics and visitors (admin host)          |
| `app/auth/keystatic/`        | Passkey login and device management                                |
| `proxy.ts`                   | The passkey gate and the admin and diary hosts' routers and CSP    |
| `instrumentation-client.ts`  | PostHog browser client, production deploys only                    |
| `lib/posthog/`               | Analytics queries (HogQL) and label writes to PostHog              |
| `lib/visitors/`              | Who each visitor is: owner, bot or person; groups; network lookups |
| `lib/`                       | Content readers, feeds, SEO, env (`lib/env.ts`), input validation  |
| `content/`                   | Keystatic collections: `posts/`, `daily/` (`.mdoc`), `quotes/`     |
| `scripts/`                   | Content audit, identity check, image sync, deploy helpers, restore |
| `ops/worker/`                | Ops Worker: backup, health checks, deploy-failure alert            |
| `legacy/`                    | The archived Framer site and the Worker that serves it             |
| `tests/`                     | `node:test` suite; `tests/integration/` needs a local Redis        |
| `site.config.mjs`            | The only home of the name, domains, handles and emails             |

## Setup

Node 24 (`.nvmrc`, `engines`).

```sh
nvm use
npm ci
cp .env.example .env.local
npm run dev
```

The site is at `http://localhost:3000`, the CMS at `/keystatic`. In dev, Keystatic runs in
local mode and writes straight to `content/`; no GitHub credentials are needed.
`.env.example` lists every variable with what it does. `npm ci` also points
`core.hooksPath` at `.githooks/`.

### The editor on your computer

The passkey gate runs in dev too: without its settings `/keystatic` answers 503.

1. In `.env.local`, set `KEYSTATIC_SESSION_SECRET` and `KEYSTATIC_ENROLL_TOKEN`, each to its
   own `openssl rand -hex 32`, and `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`
   to a Redis database at Upstash (it stores the passkey). Use one of your own, never the
   production one. Restart `npm run dev`.
2. Open `http://localhost:3000/auth/keystatic/enroll`, paste the enroll token, name the
   device and add it.
3. Open `http://localhost:3000/keystatic` and unlock with the passkey.

### Build

A production build needs three Keystatic variables, and placeholders are enough:

```sh
KEYSTATIC_GITHUB_CLIENT_ID=x KEYSTATIC_GITHUB_CLIENT_SECRET=x KEYSTATIC_SECRET=placeholder-placeholder-placeholder npm run build
```

## Gates

| Command                    | Runs                                                          |
| -------------------------- | ------------------------------------------------------------- |
| `npm run check`            | Content audit, identity check, `eslint . --quiet`, unit tests |
| `npm run verify`           | `tsc --noEmit`, `check`, `prettier --check .`                 |
| `npm test`                 | Unit tests (`tests/*.test.ts`)                                |
| `npm run test:file -- <f>` | One test file                                                 |
| `npm run verify:quick`     | `verify` without the unit tests                               |
| `npm run test:integration` | Redis integration tests; needs `redis-server` on `PATH`       |
| `npm run lighthouse`       | Build, then Lighthouse on 4 pages; fails below 0.9 (manual)   |
| `npm run e2e`              | Browser test of the build; needs `npm run build` and Chrome   |
| `npm run e2e:diary`        | Browser test of the diary; needs the build, Redis and Chrome  |
| `npm run lint`             | ESLint (next + security), warnings included                   |
| `npm run typecheck`        | `tsc --noEmit`                                                |
| `npm run format`           | Prettier over the repo                                        |
| `npm run links`            | lychee link check over content and README (manual)            |

The content audit (`scripts/audit-content.mjs`) is the gate for what the CMS saves: it fails
on any entry Keystatic cannot read back, on Markdoc code the page cannot show, and on an image
the CMS would replace with "Missing image" (not a CMS upload, or its file is missing from
`public/images/`). `images:sync` fails on any image the site cannot show, and a unit test
fails when an entry in `content/` would lose an image if saved again. The CMS fields apply
the same rules on Save, and `tests/cms-contract.test.ts` proves the CMS and all of these
checks agree. Details under [Publishing](#publishing).

Where they run:

- **pre-push** (`.githooks/pre-push`): `npm run verify:quick`, then `gitleaks` over the pushed
  commits and `osv-scanner` on the lockfile when they are installed
  ([security.md](security.md)). The unit tests are left to the Vercel build; run the ones you
  touched with `npm run test:file`. Skip once with `git push --no-verify`.
- **Vercel build** (`vercel.json`): `scripts/verify-build.mjs` (that is `npm run verify`),
  `images:sync`, `build`, then `e2e`. A merge whose files are exactly those of its pull
  request's head skips `verify` on production: Vercel already reported them green. A merge
  into a `main` that had moved on, a CMS save or any doubt runs it. A failing step
  stops the deploy and the previous deployment keeps serving. This build is the `Vercel`
  status check every pull request runs. Since 2026-12-10 branch protection makes it a
  required check on `main`; `enforce_admins` is off, so admins and the CMS's direct commits
  to `main` are not held by it.

`npm run e2e` (`tests/e2e/site.test.ts`) starts `next start` on `127.0.0.1` and drives
headless Chromium through the home page, a blog post with its images and the `/keystatic`
login gate. It fails on any page error, console error or image of the oldest post with
asset-host images that does not load; the newest post is checked without its images,
since a pull request may add one the preview build does not upload.
Analytics and third-party hosts are answered with an empty response, so it sends nothing
out. Locally it uses Google Chrome; the Vercel build uses `@sparticuz/chromium`.
Production builds skip it, so a CMS save is never held back by a browser hiccup; every
pull request runs it on its preview build.

There is no other CI. GitHub Actions is not used while the GitHub account is locked by a
billing issue (every job stops before it starts).

## Publishing

1. Write in `/keystatic` on the admin host (`admin.<your-domain>`). In production Keystatic
   commits to `main` on GitHub.
2. Vercel builds the commit: `verify`, then `images:sync`, then `next build`, then `e2e`.
   `postbuild` pings IndexNow on production builds; the browser test runs only on preview
   builds.
3. If the build fails, the site stays on the previous deploy. GitHub's `deployment_status`
   webhook tells the ops Worker, which emails within a minute that the change did not go
   live, with the commit and build log; the health check's deploy poll is the backstop.

Content rules:

- `draft: true` hides a post or daily entry everywhere. The filter lives in `lib/posts.ts` and
  `lib/daily.ts` (`getPublishedPosts`, `getPublishedPost`, and the daily equivalents); pages,
  feeds, sitemap and OG cards read those lists.
- A post without an excerpt gets the first 30 words of its body as its description.
- The content audit in `npm run check` reads every entry, drafts included, with Keystatic's
  own reader and fails on any entry Keystatic cannot read back (a loose list, an image glued
  to a line of text, a missing required field or a slug with characters other than `a-z`,
  `0-9` and `-`), on Markdoc code like `{% $name %}` that the page cannot show, on an image
  that is not a CMS upload, and on a CMS image whose original file is
  missing from `public/images/<dir>/<entry slug>/`. Everything the CMS writes passes, nested
  lists and soft breaks included. `npm run fix-content` repairs hand-edited Markdoc and only
  touches files whose body the audit rejects; `npm run audit:content:watch` re-runs the
  audit on every save.
- Redirects for renamed and archived posts (`lib/legacy-redirects.mjs`) follow the live
  slugs, so creating, renaming or deleting an entry never breaks the build.
- Quotes have no draft flag. Everything in `content/quotes/` is public.
- The CMS refuses to save what the build could not publish, with a message under the field
  that scrolls into view each time Save is refused (`lib/cms-fields.mjs`): an image that is
  not PNG, JPEG, WebP or GIF (by extension and by content, so a renamed HEIC is caught), an
  image whose file name Keystatic cannot write back (such as `photo (1).png`), a slug with
  characters other than `a-z`, `0-9` and `-`, and a body Keystatic cannot read back as the
  same text and images after saving (a list item that starts with `-`, `+` or a number and a
  dot like `1986.`, text like `{% x %}` or `{% $name %}`, a line that looks like image code
  such as `![x](y)`, or a divider at the very top).

Images: Keystatic stores uploads under `public/images/{posts,daily}/` and references them on
the asset host as `/i/<path>`. Accepted formats are PNG, JPEG, WebP and GIF; HEIC, AVIF,
TIFF, BMP and SVG are refused (export them as JPEG or PNG). Every build checks each file with
the CMS's rule (`imageProblem` in `lib/asset-path.mjs`), then converts PNG and JPEG to
upright WebP and uploads to R2 (`npm run images:sync`, mapping in `lib/asset-path.mjs`); the
renderer serves `.png`, `.jpg` and `.jpeg` references as `.webp`. Preview builds without
`R2_*` credentials do a dry run: they check and convert every image and upload nothing, so a
broken image fails the pull request instead of the production deploy. An image the asset
host already serves unchanged (its public `ETag` equals the md5 of the converted file) is
skipped before any R2 call, so a save that adds no image never needs the R2 key. Uploading
locally needs the `R2_*` variables. The originals stay in the repo even after they are on the asset
host: the CMS needs them to reopen a post, and replaces any image whose file is missing with
the text "Missing image" on the next save.

## Feeds and SEO

`/rss.xml`, `/feed.json` and `/sitemap.xml` are static route handlers sharing
`lib/feed-utils.ts`. `robots.txt` comes from `app/robots.ts`. OG cards are static files
built at deploy; there is no runtime image endpoint. Old Framer URLs redirect to the new
slug or to the archive (`lib/legacy-redirects.mjs`). Production answers on two hosts: the
site host and the diary host (`proxy.ts` keeps each to its own pages).

## Diary

How it works: [diary.md](diary.md).

- Code: `app/diary/`, `app/api/diary/`, `components/diary/`, `lib/diary/`.
- Tests: `tests/diary-*.test.ts`, and `npm run e2e:diary` (real Redis, a browser with a
  virtual passkey, an agent over MCP). Diary changes need it green before merge; the Vercel
  build does not run it.

## Analytics and visitors

How it works: [visitors.md](visitors.md); the admin host: [admin.md](admin.md).

- Code: `lib/visitors/`, `lib/posthog/`, `app/dashboard/analytics/`,
  `components/dashboard/analytics/`, `scripts/posthog-setup.mjs` (PostHog's bot filter,
  cohorts and capture alert; run by hand).
- Tests: `tests/visitor-*.test.ts`, `tests/posthog-*.test.ts`, `tests/analytics-*.test.ts`,
  `tests/visitors-page.test.ts`.

## /whisper and redacted lines

`/whisper` takes anonymous messages behind a personal-trivia quiz kept in `WHISPER_QUIZ`.
Messages go to a private R2 bucket (`WHISPER_BUCKET_NAME`) and are mailed through Resend.
That bucket is **not** backed up.

`/sidequests`, posts and daily entries can hold redacted lines, which open only with a
password. The page and the repo carry them encrypted; `POST /api/redact` opens them with
`REDACT_KEY`. Adding a line or changing the password:
[docs/ops.md](ops.md#redacted-lines).

## Credits

Next.js, Keystatic, Tailwind CSS and Vercel do the heavy lifting. The passkey gate is
[SimpleWebAuthn](https://simplewebauthn.dev). Syntax highlighting is
[sugar-high](https://github.com/huozhi/sugar-high).
