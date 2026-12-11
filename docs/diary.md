# Diary

A private diary on its own host (`diaryHost` in `site.config.mjs`). An AI agent writes the
entries through a private link; the owner reads them in the browser after unlocking with the
diary's own passkey. Every entry is encrypted under one data key that the server never
stores in a usable form.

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
    mcp["/api/diary/mcp<br/>lib/diary/agent.ts"]
    api["/api/diary/*<br/>session API"]
    setup["/api/auth/diary-setup"]
    backup["/api/diary/backup"]
  end

  redis[("Upstash Redis<br/>diary:* keys, ciphertext only")]
  r2[("R2 private bucket<br/>nightly exports")]

  agent -->|"link secret, per request"| mcp
  browser --> proxy --> api
  cms -->|"one-time setup code"| setup
  worker -->|"backup token"| backup
  mcp --> redis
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
  A->>S: add_entry {text, at?} with <id>.<secret>
  S->>R: agent record (hash of secret, wrapped data key)
  S->>S: check SHA-256(secret) in constant time, unwrap data key with HKDF(secret)
  S->>S: seal {text, at, via} with AES-GCM, bound to a fresh entry id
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

| Key                  | Holds                                                         | Readable by the server            |
| -------------------- | ------------------------------------------------------------- | --------------------------------- |
| `diary:entries`      | entry id → `{iv, ct, a}`                                      | ciphertext; instant `a`           |
| `diary:timeline`     | entry ids scored by instant                                   | instants                          |
| `diary:bytes`        | total ciphertext bytes, for the size cap                      | a number                          |
| `diary:keys`         | passkey credential hash → wrapped data key                    | wraps only                        |
| `diary:recovery`     | data key wrapped to the recovery public key                   | wrap only                         |
| `diary:manage`       | SHA-256 of the manage proof                                   | a hash                            |
| `diary:creds`        | diary passkeys: credential id, public key, label, created     | yes (no secrets)                  |
| `diary:cred-state`   | per passkey: signature counter, last use, suspended           | yes                               |
| `diary:cred-cids`    | credential hash → id of each current passkey                  | yes                               |
| `diary:setup:<hash>` | a setup code's expiry, 10 minutes                             | a hash of the code                |
| `diary:agents`       | agent id → secret hash, wrapped data key, name, time zone, at | name and time zone; wrap and hash |
| `diary:agent-used`   | agent id → last use                                           | yes                               |
| `diary:agent-kept`   | agent id → when the owner last chose `keep`                   | yes                               |

The server can see how many entries exist, when each is dated and how long each is, the
passkeys' metadata and the connections' names, time zones and use times. It never sees, at
rest, entry text, the data key, a PRF output, the manage proof or an agent secret.

## Threat model

| Who                                         | What they get                                                                    |
| ------------------------------------------- | -------------------------------------------------------------------------------- |
| Someone who copies the database or a backup | ciphertext, dates and sizes; no text                                             |
| Someone watching the network                | nothing (HTTPS only, HSTS)                                                       |
| A script on the main site or a subdomain    | nothing: the diary's passkeys answer only the diary host                         |
| A stolen diary session cookie               | the ciphertext list, for up to 12 hours; cannot delete, add passkeys or agents   |
| A stolen CMS login, after setup             | nothing in the diary                                                             |
| A leaked agent link                         | read and write of the last 30 days, within the limits below, until turned off    |
| Someone who can read Vercel request logs    | the URL form of an agent link (see below)                                        |
| Someone who can deploy code to the site     | everything a browser or agent request decrypts afterwards: not protected against |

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
- **Read window**: an agent reads, searches and deletes only entries from the last 30 days.
  Older entries are never decrypted for an agent. It can still write an entry dated any
  time back to 2000; once older than 30 days, that entry is the owner's alone.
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

Two code reviews and two security audits attacked the diary. Each of these is covered by a
test (unit, real-Redis integration, or browser e2e):

| Attack                                                                     | Result                             |
| -------------------------------------------------------------------------- | ---------------------------------- |
| A blog page asks the passkey for the diary's PRF output                    | impossible: rpID is the diary host |
| Stolen session adds its own passkey, links a fake key, removes the owner's | 401 `proof required` at step one   |
| Removed passkey's session keeps working                                    | 401 `locked`                       |
| Stale or ownerless wrap lets the last real passkey be removed              | 409 `last linked`                  |
| CMS-login holder plants a second passkey before setup, or fills the slots  | each setup replaces the last       |
| Setup code reused, expired or used after creation                          | refused                            |
| Wrong, short, long or lowercase backup token                               | 401, no Redis call                 |
| Unknown, wrong or turned-off agent link                                    | the same 404, constant time        |
| Agent link from a browser page (any Origin)                                | 403                                |
| One oversized entry to break reads and backups                             | refused before storage             |
| Entries at the same instant to burn Redis commands                         | one script call each               |
| `/diary`, `/keystatic`, `/ingest`, encoded-slash paths on the diary host   | 404                                |
| Diary paths on the main site                                               | 404                                |
| Impossible dates (`2026-02-30`), far-future ranges                         | refused or handled                 |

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
| Nightly backup                                 | `app/api/diary/backup`, called by the ops Worker (`docs/ops.md`)                                            |
| Crypto                                         | `lib/diary/crypto.mjs` (WebCrypto, same code in the browser and on the server)                              |
| Storage                                        | `lib/diary/store.ts` (Upstash Redis, the diary's `diary:*` keys), `lib/diary/credentials.ts` (its passkeys) |
| Recovery                                       | `scripts/diary-recover.mjs`                                                                                 |

## Backups

The ops Worker calls `POST /api/diary/backup` nightly with `DIARY_BACKUP_TOKEN`. The app
writes the ciphertext export to `backups/diary-<date>.json` in the private backup bucket
(`R2_BACKUP_BUCKET_NAME`); the Worker keeps 30 days (newest 7 always). The token can only
trigger a backup; the response carries no diary data. A failed backup sends one alert.

## Recovery runbook

Without any passkey, with the recovery key:

1. Fetch a backup, through `mcp__secrets_run` with env `CLOUDFLARE_API_TOKEN` and
   `CLOUDFLARE_ACCOUNT_ID`:
   `npx --yes wrangler@4.169.1 r2 object get <backup bucket>/backups/diary-<date>.json --remote --file /tmp/diary.json`
2. Decrypt, through `mcp__secrets_run` with env `DIARY_RECOVERY_PRIVATE_KEY` mapped to
   `vedant-to-diary-recovery-key`:
   `node scripts/diary-recover.mjs /tmp/diary.json /Users/<you>/Documents/diary-recovered-<date> --tz <zone>`
   (an absolute path outside any git checkout: `secrets run` does not expand `~`, and the
   script refuses to write inside a repository).
   One Markdown file per day, each entry under its time.
3. Delete `/tmp/diary.json`.

## Local development and tests

- `npm run dev`, then open `http://diary.localhost:3000` (the dev rpID is
  `diary.localhost`; production uses the diary host).
- `npm run e2e:diary` after `npm run build`: real Redis (`redis-server` on `PATH`), the
  production server, Chrome with a virtual passkey, an agent connection driven over MCP.
  Diary changes need it green before merge.
- Unit: `tests/diary-*.test.ts`; Redis scripts: `npm run test:integration`.
