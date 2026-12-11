# Diary

A private diary on its own host (`diaryHost` in `site.config.mjs`). An AI agent writes the
entries, with photos if it has them, through a private link; the owner reads them in the
browser after unlocking with the diary's own passkey. Every entry and photo is encrypted
under one data key that the server never stores in a usable form.

This document is the architecture: what runs where, how an entry travels, which key opens
what, what each party can see, the limits, and the attacks that were tried against it.

## Overview

```mermaid
flowchart LR
  agent["AI agent<br/>(Instinct, any MCP client)"]
  browser["Owner's browser<br/>diary page"]
  cms["CMS login<br/>(site host)"]
  worker["ops Worker<br/>(Cloudflare, nightly)"]

  subgraph app["Next.js app on Vercel"]
    proxy["proxy.ts<br/>diary host: 404 for everything else"]
    mcp["/api/diary/mcp (+ /photos)<br/>lib/diary/agent.ts, photos.ts"]
    api["/api/diary/*<br/>session API"]
    setup["/api/auth/diary-setup"]
    backup["/api/diary/backup"]
  end

  redis[("Upstash Redis<br/>diary:* keys, ciphertext only")]
  r2[("R2 private bucket<br/>encrypted photos, nightly exports")]
  web["Photo host<br/>(a link the agent gives)"]

  agent -->|"link secret, per request"| mcp
  browser --> proxy --> api
  cms -->|"one-time setup code"| setup
  worker -->|"backup token"| backup
  mcp --> redis
  mcp -->|"encrypted photo"| r2
  mcp -->|"download, public https only"| web
  api -->|"encrypted photo, read"| r2
  api --> redis
  setup --> redis
  backup --> redis
  backup --> r2
```

- The diary lives on its own host. On the site host every diary path is a 404, and on the
  diary host every path that isn't the diary is a 404 (`proxy.ts`, `diaryProxy`).
- The browser decrypts entries itself. The server decrypts only for an agent request, which
  carries the key that opens the diary for that one request.
- Nothing about the diary is secret in this repository: no keys, tokens or entries. Its
  safety rests on the keys, not on the design staying hidden.

## How an entry travels

### An agent writes an entry

```mermaid
sequenceDiagram
  participant A as Agent
  participant S as Server (agent.ts)
  participant R as Redis
  A->>S: add_entry {text, at?, photos?} with <id>.<secret>
  S->>R: agent record (hash of secret, wrapped data key)
  S->>S: check SHA-256(secret) in constant time, unwrap data key with HKDF(secret)
  S->>S: photos: download link or take the upload, shrink to 3000 px keeping all metadata
  S->>S: seal each photo with AES-GCM under the data key, bound to its photo id
  S->>S: seal {text, at, via, photos} with AES-GCM, bound to a fresh entry id
  S->>R: one script stores ciphertext + timeline instant + byte count
  S-->>A: "Saved for <day> at <time>"
  Note over S: the data key and the secret are zeroed after the request
```

### The owner reads the diary

```mermaid
sequenceDiagram
  participant B as Browser
  participant S as Server
  participant R as Redis
  B->>S: unlock options
  B->>B: Touch ID: passkey assertion with PRF (salt is fixed and public)
  B->>S: assertion (PRF output stays in the browser)
  S->>R: verify passkey (diary:creds), check counter
  S-->>B: session cookie + this passkey's wrap of the data key
  B->>B: HKDF(PRF output) unwraps the data key; derive the manage proof; zero raw bytes
  B->>S: GET /api/diary/entries (pages bounded by count and bytes)
  S-->>B: ciphertext only
  B->>B: decrypt and show as plain text, never as HTML
```

### First setup

1. Sign in to the CMS, open `/auth/keystatic/diary`, choose `set up the diary passkey`.
2. The site mints a one-time code (32 random bytes, only its SHA-256 stored, 10 minutes)
   and opens `https://<diary host>/#setup=<code>`. The code travels in the URL fragment,
   which never reaches a server or a log; the page removes it from the address bar at once.
3. The page creates the diary passkey (rpID = the diary host) and refuses one without PRF.
4. The first unlock creates the diary: a random data key, wrapped for that passkey and to
   the offline recovery key, plus the hash of the manage proof, in one atomic script.

Setup codes work only until the diary is created. Before that, each new setup passkey
replaces any earlier one, so there is never more than one.

## Keys

```mermaid
flowchart TD
  dk["Data key<br/>32 random bytes, made in the browser once"]
  prf["Passkey PRF output<br/>(diary host only)"] -->|"HKDF diary/kek/v1"| kek1["passkey key"]
  sec["Agent link secret<br/>(256 bits)"] -->|"HKDF diary/agent-kek/v1"| kek2["agent key"]
  rec["Recovery key pair<br/>(P-256, private half offline)"]
  kek1 -->|"wraps"| dk
  kek2 -->|"wraps"| dk
  rec -->|"ECDH-ES wraps"| dk
  dk -->|"AES-256-GCM, bound to entry id"| entries["Entries"]
  dk -->|"HKDF diary/manage/v1"| proof["Manage proof<br/>(server keeps only its SHA-256)"]
```

- **Data key**: made in the browser on the first unlock. Entries are AES-GCM under it, each
  bound to its id (`diary/entry/v2|<id>`), so an entry can't be moved to another id.
- **Diary passkeys**: registered for the diary host only, so no page on the main site or any
  other subdomain can ask them for anything. Each passkey's PRF output derives a key that
  wraps the data key (`diary:keys`). A passkey without PRF is refused when it is created
  (iCloud Keychain passkeys have it). A passkey whose signature counter goes backwards is
  suspended: it opens nothing until removed.
- **Manage proof**: derived from the data key. The page sends it as `X-Diary-Proof` with
  every request that adds or removes a passkey, links a key, connects, keeps or turns off
  an agent, or deletes an entry; the server compares its hash in constant time (401
  without it, 403 when wrong). A stolen session cookie alone therefore changes nothing.
- **Recovery key**: an offline key pair. The public half is in
  `lib/diary/recovery-public-key.mjs`; the private half is only in the secrets catalog as
  `vedant-to-diary-recovery-key`. It opens every backup. It cannot be rotated for an
  existing diary.
- **Agent link**: `<id>.<secret>`. The browser stores SHA-256 of the secret and the data key
  wrapped under a key derived from the secret (`diary:agents`). Turning a connection off
  deletes its wrap, so the secret opens nothing afterwards. Backups leave connections out,
  so an old backup plus an old link opens nothing.

## What is stored

| Key                          | Holds                                                                                                  | Readable by the server            |
| ---------------------------- | ------------------------------------------------------------------------------------------------------ | --------------------------------- |
| `diary:entries`              | entry id → `{iv, ct, a}`                                                                               | ciphertext; instant `a`           |
| `diary:timeline`             | entry ids scored by instant                                                                            | instants                          |
| `diary:bytes`                | total ciphertext bytes, for the size cap                                                               | a number                          |
| `diary:keys`                 | passkey credential hash → wrapped data key                                                             | wraps only                        |
| `diary:recovery`             | data key wrapped to the recovery public key                                                            | wrap only                         |
| `diary:manage`               | SHA-256 of the manage proof                                                                            | a hash                            |
| `diary:creds`                | diary passkeys: credential id, public key, label, created                                              | yes (no secrets)                  |
| `diary:cred-state`           | per passkey: signature counter, last use, suspended                                                    | yes                               |
| `diary:cred-cids`            | credential hash → id of each current passkey                                                           | yes                               |
| `diary:setup:<hash>`         | a setup code's expiry, 10 minutes                                                                      | a hash of the code                |
| `diary:agents`               | agent id → secret hash, wrapped data key, name, time zone, at                                          | name and time zone; wrap and hash |
| `diary:agent-used`           | agent id → last use                                                                                    | yes                               |
| `diary:agent-kept`           | agent id → when the owner last chose `keep`                                                            | yes                               |
| `diary:photos`               | photo id → entry id, stored bytes, type, width, height, at                                             | yes (no image)                    |
| `diary:entry-photos`         | entry id → its photo ids, so a delete finds them                                                       | yes                               |
| `diary:photo-pending`        | uploaded photos not yet in an entry; purged after 65 minutes by the next photo save or the nightly run | yes                               |
| `diary:photo-trash`          | photos of deleted entries (purged after 30 days)                                                       | yes                               |
| `diary:photo-bytes`          | stored photo bytes, for the size cap (trash not counted)                                               | a number                          |
| `diary:photo-trash-bytes`    | bytes of trashed photos                                                                                | a number                          |
| `diary:photo-budget:<agent>` | photos a connection stored in the last 24 hours, with sizes                                            | ids and sizes                     |
| R2 `diary/photos/<id>`       | the photo, `iv ‖ AES-GCM ciphertext`, bound to `diary/photo/v1\|<id>`                                  | ciphertext only                   |

The server can see how many entries exist, when each is dated and how long each is, how
many photos each has with their type, size and dimensions, the passkeys' metadata and the
connections' names, time zones and use times. It never sees, at rest, entry text, photo
contents or their metadata (location, time, camera), the data key, a PRF output, the
manage proof or an agent secret. Like entry text, a photo is in the server's memory for the
one request that stores it.

## Threat model

| Who                                         | What they get                                                                                      |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Someone who copies the database or a backup | ciphertext, dates and sizes; no text, no photos, no photo locations                                |
| Someone watching the network                | nothing (HTTPS only, HSTS)                                                                         |
| A script on the main site or a subdomain    | nothing: the diary's passkeys answer only the diary host                                           |
| A stolen diary session cookie               | the ciphertext list, for up to 12 hours; cannot delete, add passkeys or agents                     |
| A stolen CMS login, after setup             | nothing in the diary                                                                               |
| A leaked agent link                         | read and write of the last 30 days' text (never photos), within the limits below, until turned off |
| Someone who can read Vercel request logs    | the URL form of an agent link (see below)                                                          |
| Someone who can deploy code to the site     | everything a browser or agent request decrypts afterwards: not protected against                   |
| The host of a photo link                    | that our server downloaded it, and from which address                                              |

The URL form of an agent link (`/api/diary/mcp/<id>.<secret>`) is in Vercel's request logs
for as long as the plan keeps them; today only the owner can read them and no log drain
exists. Agents that can send a header should use `Authorization: Bearer <id>.<secret>` on
`/api/diary/mcp`, which keeps the secret out of every log. Never add a log drain, a viewer
seat or a log integration to the Vercel project while URL-form links are on.

## Agents

- **Connecting**: unlock, `agents` → `connect an agent`, name it, copy the line shown once,
  and paste it to the agent. The link is an MCP server (streamable HTTP); a plain GET on it
  returns instructions for agents that only speak HTTP. Connecting needs a passkey unlock
  from the last 5 minutes and the manage proof.
- **Tools**: `add_entry`, `read_entries`, `list_days`, `search_entries`, `delete_entry`.
  Times are in the time zone the browser had when the connection was made.
- **Photos**: `add_entry` takes up to 4 photos, each a link (`{url}`) the server downloads,
  up to 25 MB, or an upload id (`{upload}`) from `POST <link>/photos` (header form:
  `POST /api/diary/mcp/photos`), raw bytes up to 4 MB (Vercel's request cap is 4.5 MB),
  valid for an hour. JPEG, PNG and still WebP are shrunk to fit 3000 × 3000 px. JPEG output
  keeps EXIF (GPS, time, camera, orientation), the ICC profile, XMP and IPTC; WebP output
  (images with transparency) keeps EXIF, ICC and XMP. Re-encoding drops JPEG comments, PNG
  text chunks other than XMP and extra JPEG segments such as iPhone depth and HDR gain
  maps. GIF, animated WebP, HEIC and photos re-encoding would not shrink are stored byte
  for byte, all metadata included. PNG and WebP over 50 million pixels are refused before
  decoding, and each instance processes one photo at a time. Link downloads accept public
  https addresses only: private, loopback,
  link-local, CGNAT, multicast and ULA addresses are refused, the connection goes only to
  the address that was checked, redirects (at most 3) are checked again, and the whole
  download has 15 seconds. Agents never get photos back: reads say `(2 photos)`. The
  timeline fetches each photo's ciphertext (`GET /api/diary/photos/<id>`, a streamed
  response, so Vercel's 4.5 MB response cap does not apply) and decrypts it in the page.
- **Read window**: an agent reads, searches and deletes only entries from the last 30 days.
  Older entries are never decrypted for an agent. It can still write an entry dated any
  time back to 2000; once older than 30 days, that entry is the owner's alone.
  Known, accepted leak: because it can write at any date, a link can learn whether an
  older entry sits at one exact instant by filling the 1 000 ms after it (1 000 entries
  the owner sees, five hours of the add limit per probe), and it learns when the diary
  is full.
- **Expiry**: a link expires 90 days after it was last used, so a link in use never
  expires and a forgotten one dies on its own. The agents list shows each link's expiry,
  and `keep` restarts the 90 days. An expired link answers that it expired, then opens
  nothing; the owner connects the agent again.
- **Turning off**: the agents list, `turn off`. Its wrap is deleted at once.

## Limits

| Limit                                     | Value                                        |
| ----------------------------------------- | -------------------------------------------- |
| Agent requests, per connection            | 60 per 10 minutes                            |
| Agent requests, per IP before any lookup  | 120 per 10 minutes                           |
| Entries an agent adds                     | 200 per hour                                 |
| Entries an agent deletes                  | 20 per day                                   |
| Photos an agent stores                    | 60 per hour; 4 per entry                     |
| One photo                                 | 25 MB by link, 4 MB by upload                |
| Photo bytes per connection                | 1 GiB per 24 hours                           |
| One photo's pixels (PNG, WebP)            | 50 million                                   |
| All photos                                | 5 GiB stored, not counting deleted ones      |
| Text of one entry                         | 20 000 characters                            |
| Whole diary                               | 100 000 entries and 64 MiB of ciphertext     |
| Agent connections                         | 10                                           |
| Diary passkeys                            | 10                                           |
| Unlocks                                   | 30 per 10 minutes per IP (start and finish)  |
| Adding a passkey                          | 10 starts, 30 finishes per 10 minutes per IP |
| Setup codes                               | 5 per hour per IP; 10 minutes; single use    |
| Browser session                           | 30 minutes sliding, 12 hours at most         |
| Page idle lock                            | 15 minutes; also on reload, lock, tab close  |
| Fresh unlock for agent or passkey changes | 5 minutes                                    |

The same Redis holds the CMS login and every rate limit, so these caps keep a leaked link
from hurting anything but the diary.

## Sessions

The browser session (`diary_session`) is separate from the CMS one: its own HMAC key
derived from `KEYSTATIC_SESSION_SECRET`, host-only, HttpOnly, SameSite=Strict, Secure.
Revoking CMS sessions also ends diary sessions. Every request checks that the passkey that
opened the session is still current (`diary:cred-cids`), so removing or suspending a
passkey ends its sessions at once; a page still open with one locks the next time it talks
to the diary or comes back into view. The page forgets the data key and the manage proof on
reload, on `lock`, when the tab closes and after 15 idle minutes.

Removing a passkey is refused for the passkey this session unlocked with, and for the last
current passkey that holds a wrap of the data key.

## Attacks tried and refused

Two code reviews and three security audits attacked the diary. Each of these is covered by a
test (unit, real-Redis integration, or browser e2e):

| Attack                                                                     | Result                                                            |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| A blog page asks the passkey for the diary's PRF output                    | impossible: rpID is the diary host                                |
| Stolen session adds its own passkey, links a fake key, removes the owner's | 401 `proof required` at step one                                  |
| Removed passkey's session keeps working                                    | 401 `locked`                                                      |
| Stale or ownerless wrap lets the last real passkey be removed              | 409 `last linked`                                                 |
| CMS-login holder plants a second passkey before setup, or fills the slots  | each setup replaces the last                                      |
| Setup code reused, expired or used after creation                          | refused                                                           |
| Wrong, short, long or lowercase backup token                               | 401, no Redis call                                                |
| Unknown, wrong or turned-off agent link                                    | the same 404, constant time                                       |
| Agent link from a browser page (any Origin)                                | 403                                                               |
| One oversized entry to break reads and backups                             | refused before storage                                            |
| Entries at the same instant to burn Redis commands                         | one script call each                                              |
| `/diary`, `/keystatic`, `/ingest`, encoded-slash paths on the diary host   | 404                                                               |
| Diary paths on the main site                                               | 404                                                               |
| A photo link to a private address, or one that redirects there             | refused before connecting                                         |
| A photo link that swaps its DNS answer between check and connect           | connects only to the checked address                              |
| Oversized, endless or non-image photo downloads and uploads                | refused (25 MB, 15 s, 4 MB, type sniffed)                         |
| An agent asks for a photo's bytes                                          | impossible: reads give a count                                    |
| A deleted entry's photo through the photo route                            | 404                                                               |
| A 34-byte image that decodes to 16000 × 16000 pixels                       | refused before decoding                                           |
| One link fills photo storage to lock the owner out                         | 1 GiB a day per link; deleted and stale photos free space at once |
| Impossible dates (`2026-02-30`), far-future ranges                         | refused or handled                                                |

Passive checks of the live host: Mozilla Observatory A+ (130, 12 of 12), TLS 1.2 and 1.3
only, zero third-party or analytics requests from the page.

## What is where

| Piece                                          | Where                                                                                                       |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Host routing, headers, 404 for everything else | `proxy.ts` (`diaryProxy`), `next.config.mjs`                                                                |
| Page                                           | `app/diary/` (reached only by the `beforeFiles` rewrite of `/` in `next.config.mjs`), `components/diary/`   |
| Session API (browser)                          | `app/api/diary/{unlock,init,keys,lock,entries,agents,enroll,passkeys}`, `lib/diary/guard.ts`                |
| Diary passkeys                                 | `lib/diary/credentials.ts`, `lib/diary/enroll.ts`                                                           |
| First passkey's setup code                     | `app/auth/keystatic/diary/` (CMS page), `app/api/auth/diary-setup`                                          |
| Agent link (MCP)                               | `app/api/diary/mcp/`, `lib/diary/agent.ts`                                                                  |
| Photos                                         | `lib/diary/photos.ts`, `lib/diary/fetch-photo.ts`, `app/api/diary/photos/`, `components/diary/photo.tsx`    |
| Nightly backup                                 | `app/api/diary/backup`, called by the ops Worker (`docs/ops.md`)                                            |
| Crypto                                         | `lib/diary/crypto.mjs` (WebCrypto, same code in the browser and on the server)                              |
| Storage                                        | `lib/diary/store.ts` (Upstash Redis, the diary's `diary:*` keys), `lib/diary/credentials.ts` (its passkeys) |
| Recovery                                       | `scripts/diary-recover.mjs`                                                                                 |
| WhatsApp import (one-time, on the Mac)         | `scripts/whatsapp-diary.mjs`                                                                                |

## Backups

The ops Worker calls `POST /api/diary/backup` nightly with `DIARY_BACKUP_TOKEN`. The app
writes the ciphertext export to `backups/diary-<date>.json` in the private backup bucket
(`R2_BACKUP_BUCKET_NAME`); the Worker keeps 30 days (newest 7 always). The token can only
trigger a backup; the response carries no diary data. A failed backup sends one alert.

Photos are not copied into the export: they already sit encrypted in the same bucket under
`diary/photos/`, and the export lists each photo's record. A deleted entry's photos stay
there 30 days, so every kept backup can still restore them; the nightly run then removes
them, and uploads no entry claimed within an hour.

## Recovery runbook

Without any passkey, with the recovery key:

1. Fetch a backup, through `mcp__secrets_run` with env `CLOUDFLARE_API_TOKEN` and
   `CLOUDFLARE_ACCOUNT_ID`:
   `npx --yes wrangler@4.169.1 r2 object get <backup bucket>/backups/diary-<date>.json --remote --file /tmp/diary.json`
2. Decrypt, through `mcp__secrets_run` with env `DIARY_RECOVERY_PRIVATE_KEY` mapped to
   `vedant-to-diary-recovery-key`:
   `node scripts/diary-recover.mjs /tmp/diary.json /Users/<you>/Documents/diary-recovered-<date> --tz <zone> [--photos /tmp/diary-photos]`
   (an absolute path outside any git checkout: `secrets run` does not expand `~`, and the
   script refuses to write inside a repository).
   One Markdown file per day, each entry under its time. For photos, first download each
   `diary/photos/<id>` named in the export's `photos` records into `/tmp/diary-photos/`
   (file name = photo id) with the same `wrangler r2 object get`; the script decrypts them
   next to the day files and links them. Photos it can't find are counted, not fatal.
3. Delete `/tmp/diary.json` and `/tmp/diary-photos/`.

## WhatsApp import

A one-time import of the owner's own emotional messages from one WhatsApp group chat
(`<name>` below) into the diary, each entry at its first message's time.
`scripts/whatsapp-diary.mjs` runs on the Mac with Node 24 and adds no dependency.

**What it does.** It copies WhatsApp Desktop's `ChatStorage.sqlite` (and its `-wal`) from
`~/Library/Group Containers/group.net.whatsapp.WhatsApp.shared` into its own `tmp/`, opens
the copy read-only, reads the messages of the one group named `<name>` and nothing else, and
deletes the copy before anything else happens. WhatsApp stores some messages more than once
(same message id, several rows): each counts once, its lowest row. A message's words are the
text of a text or link message and the caption of a photo or video; voice notes, files and
other media have none and are not imported (voice notes are counted).

A headless `claude -p` (safe mode, hooks off, no tools, no MCP servers, no session,
schema-checked answer, the text on stdin only) reads the conversation in windows of about
24 000 characters, cut at the longest silence, each after about 3 000 characters of what came
before, and scores every one of the owner's messages 1 to 5 against a fixed rubric: only his
inner life (feelings, reflections, confessions, milestones) scores 4 or 5, a short line
included; work, logistics and numbers, codes, contact details or links never do. Others'
messages are in the windows as context only, labelled `other` with no name, number or group
member: their words go to the scorer and nowhere else (never into an entry, the state or the
output). His kept messages (4 or 5) written within 10 minutes of the kept one before, with no
message of his left out between them, form one entry at the first one's time, saved through
an agent link named `whatsapp` with `add_entry`. An entry over 20 000 characters becomes
several entries one second apart. Messages younger than 15 minutes are judged by a later run,
and no entry is formed that one of them could still join.

**Commands** (in the repo, with `node` 24):

| Command                                                | What it does                                                                                               |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `node scripts/whatsapp-diary.mjs scan --chat "<name>"` | counts and first/last dates of the chat; writes no state, sends nothing                                    |
| `… run --first-import --chat "<name>" --dry-run`       | first run: scores every message, a second model rescores up to 40 in context, prints counts; sends nothing |
| `… run --max <n> [--limit <k>]`                        | saves what is kept; refuses when more than `n` entries are waiting; `--limit` saves only the oldest `k`    |
| `… run --max <n> --uncertain resend\|saved`            | decides the parts listed as uncertain: send them again, or record them as saved                            |
| `… status [--threshold <1-5>]`                         | the counts from the state file alone                                                                       |
| `… check`                                              | reads the link from the Keychain and asks the diary for its tools; prints `link ok`                        |

Every command takes `--home <dir>` and `--config <file>` (JSON overriding any default: paths,
endpoint, Keychain name, models, threshold, gaps, pacing, waits). The endpoint must be on the
diary's origin (or on `127.0.0.1`, for tests) and the scorer and `security` must be absolute
paths. Exit 0 done, 1 stopped (one line on stderr), 2 bad usage. Output is counts, dates and
codes, never message text. A dry run records only the scores; entries are formed and recorded
by the first real run that passes `--max`, so the threshold can change until then (after it,
use a new `--home`).

**Files on the Mac.** `~/.local/share/whatsapp-diary/` (0700, refused inside a git checkout,
and refused when it holds anything but the files below and `.DS_Store`): `state.jsonl` (0600,
append-only, fsynced, format 2: a `judged` line with id and score per message of his, a
`scored` line per entry with its message ids and time, then diary entry ids and failure
codes; never text; a state from the earlier dump scorer is refused with `use a new
--home`), `run.log` (the output of a background run, when redirected there), `run.lock` (the
running pid; taken atomically, so two runs started together cannot both hold it; a lock
whose pid is dead is replaced, an empty one counts as held), `tmp/` (`snap-<pid>`, the
database copy, and `judge-<pid>`, the scorer's empty working dir: removed when done, on
Ctrl-C, SIGTERM and SIGHUP, and by the next run; `scan` removes only those whose pid is
dead; nothing else in `tmp/` is touched). The link is a Keychain item named after the site
host, read with `/usr/bin/security` inside the process and sent only as the bearer header.

**How each part fails.**

- WhatsApp unreadable: `cannot read WhatsApp's data (Operation not permitted)` until macOS
  lets the terminal app access data from other apps, or Full Disk Access is given to the
  program that runs the script. When WhatsApp writes to its files while they are copied
  (their size, time or inode differ before and after), or the copy is malformed, it is taken
  again, up to 3 times; then `WhatsApp kept writing while it was copied; quit WhatsApp and
run again.` A changed database names the missing column.
- Scorer down or answering out of shape (not exactly one score 1–5 per numbered message): one
  retry after 10 s, then `the scorer failed`; nothing is saved, and windows already scored
  stay in the state.
- Link off, wrong or expired: the first request answers 404 or 410 and the run stops before
  saving anything.
- Limits: requests are 10.5 s apart (the link allows 60 per 10 minutes); `Too many entries`
  (200 per hour) waits 5 minutes and tries again, up to 24 times.
- Diary not reached (connection refused, no DNS, no route, TLS refused): the request never
  left, so the entry is recorded as unsent and the run stops with `the diary could not be
reached; stopped.`
- Answer lost (dropped connection, timeout, unreadable answer, crash, kill): the entry is
  marked pending right before it is sent, after the pacing wait, so a kill during the wait
  leaves it unsent. A lost answer is settled at once: when its day is within the link's 30
  days `read_entries` looks for it and it is recorded as saved, or sent once more. Older ones
  cannot be looked up: the entry becomes uncertain and the run stops with `an answer from
the diary was lost; stopped. Run again to continue.`, so a run leaves at most one. A second
  lost answer for the same entry stops the same way. A run killed mid-request leaves it
  pending; the next run settles it the same way first. Uncertain entries are listed with
  their date and time; the owner looks in the diary and runs `--uncertain saved` or
  `--uncertain resend`.
- `Nothing was saved; try again.` or an HTTP 5xx for an entry: the diary may still have
  stored it, so it is settled like a lost answer (looked up, or uncertain), then the run
  stops with `the diary refused (<code>); stopped.` It is never sent again blindly.
- An entry the diary refuses for its time, length or a crowded instant is recorded as failed
  with a code and the run goes on; a full or unset diary stops the run.

**The way back.** Turning off the `whatsapp` connection in the agents list stops every
write. Imported entries are listed by id and time in `state.jsonl`; removing one is the
diary page's delete, one at a time. No tool restores a nightly backup into the store.

**Turned down.**

- Screen control of WhatsApp: times only to the minute, and messages skipped while scrolling.
- The phone's Export chat: a manual step, no message ids to resume by, and locale-dependent
  text to parse.
- An hourly launchd job: it needs Full Disk Access on a program that runs unattended, and the
  owner chose a one-time import (new messages keep going through Instinct).

## Local development and tests

- `npm run dev`, then open `http://diary.localhost:3000` (the dev rpID is
  `diary.localhost`; production uses the diary host).
- `npm run e2e:diary` after `npm run build`: real Redis (`redis-server` on `PATH`), the
  production server, Chrome with a virtual passkey, an agent connection driven over MCP.
  Diary changes need it green before merge.
- Unit: `tests/diary-*.test.ts`, the WhatsApp import `tests/whatsapp-diary.test.ts`; Redis
  scripts: `npm run test:integration`.
