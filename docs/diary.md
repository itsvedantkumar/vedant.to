# Diary

A private diary on its own host (`diaryHost` in `site.config.mjs`). An agent writes the
entries; the owner reads them in the browser after unlocking with a passkey. Everything is
encrypted at rest under one data key the server never stores in a usable form.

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

## Threat model

Protected: the text of every entry, against anyone who reads the database or a backup, or
watches the network. Not protected: anyone who can deploy code to the site (a malicious
deployment could read what the browser or an agent request decrypts), and anyone holding a
live agent link (it reads and writes, by the owner's choice).

An agent link in its URL form (`/api/diary/mcp/<id>.<secret>`) is visible to anyone who
can read the site's request logs on Vercel, for as long as the plan keeps them (today only
the owner can read them, and no log drain exists). Agents that can send a header should use
the header form instead, which keeps the secret out of every log. Never add a log drain, a
viewer seat or a log integration to the Vercel project while URL-form links are on.

The server can see: how many entries exist, when each is dated, how long each is; each
diary passkey's credential id, public key, device label (iphone, mac, …), creation and
last-use time, and the hash of its credential id; each agent connection's name, time zone,
creation and last-use time. It never sees: entry text at rest, the data key, a PRF output,
the manage proof at rest (it stores only a hash), or an agent secret at rest (it stores
only a hash; a request carries the secret, and the URL form puts it in the request path).

A stolen diary session cookie (say, copied from a device left unlocked) reads ciphertext
and nothing else: every request that changes who can open the diary or deletes anything
also needs the manage proof (see Keys), which only a page holding the data key can make.

Limits that keep a leaked link from hurting anything but the diary (the same Redis holds
the CMS login and every rate limit): 60 requests per 10 minutes per connection, 200 adds
an hour, 20 deletes a day, 100 000 entries and 64 MiB of ciphertext in all.

## Keys

- **Data key**: 32 random bytes made in the browser on the first unlock. Entries are
  AES-GCM under it, each bound to its id (`diary/entry/v2|<id>`).
- **Passkeys**: the diary has its own passkeys, registered for the diary host only (rpID =
  the diary host), so no page on the main site or another subdomain can ask them for
  anything. The WebAuthn PRF output of each passkey derives a key-encryption key (HKDF,
  `diary/kek/v1`) that wraps the data key (`diary:keys`). A passkey without PRF is refused
  when it is created (iCloud Keychain passkeys have it). The first diary passkey is created
  from the CMS: sign in, open `/auth/keystatic/diary` and choose `set up the diary passkey`;
  it opens the diary with a one-time code (10 minutes, in the URL fragment, which never
  reaches a server) and works only until the diary is created, which its first unlock
  does: until any of `diary:recovery`, `diary:keys`, `diary:timeline` or `diary:manage`
  exists, the same keys init refuses over. Each setup code's passkey replaces every
  passkey made before it (they open nothing yet, and their sessions end), so there is
  only ever one before creation: a first passkey whose unlock gave no PRF output is not a
  dead end (the page links back to the setup page), and another CMS-session holder can
  neither plant a passkey that outlives creation nor fill the slots. More passkeys are
  added from inside the unlocked diary (`agents` → `add another passkey`), which needs a
  passkey unlock from the last 5 minutes and the manage proof; the page then unlocks once
  with the new passkey alone and wraps the data key for it. Removing one needs the same,
  and is refused for the passkey this session unlocked with and for the last wrap a
  current passkey holds (a wrap no passkey owns, or a suspended passkey's, does not count).
  A passkey whose signature counter goes backwards is suspended: it opens nothing until
  removed. Removing or suspending a passkey ends every session it opened.
- **Manage proof**: 32 bytes derived from the data key (HKDF, `diary/manage/v1`). The first
  unlock stores its SHA-256 (`diary:manage`) with the rest of the diary; every unlock
  derives it again before the raw key is zeroed and keeps it in the page's memory. The
  page sends it as `X-Diary-Proof` with every request that adds or removes a passkey,
  links a key, connects or turns off an agent, or deletes an entry; the server compares
  its hash in constant time (401 without it, 403 when wrong).
- **Recovery key**: an offline P-256 key pair. The public half is in
  `lib/diary/recovery-public-key.mjs`; the private half is only in the secrets catalog as
  `vedant-to-diary-recovery-key`. The first unlock stores the data key wrapped to it
  (`diary:recovery`). It cannot be rotated for an existing diary.
- **Agent connections**: `<id>.<secret>`. The browser derives a key from the secret (HKDF,
  `diary/agent-kek/v1`) and stores the data key wrapped under it, plus SHA-256 of the
  secret, in `diary:agents`. Each agent request carries the secret; the server checks the
  hash, unwraps the data key for that request only and forgets it. Turning a connection off
  deletes its wrap, so the secret opens nothing afterwards. Backups leave connections out,
  so an old backup plus an old link opens nothing.

## Sessions

The browser session (`diary_session`) is separate from the CMS one: its own HMAC key
derived from `KEYSTATIC_SESSION_SECRET`, host-only, SameSite=Strict, 30 minutes sliding
and 12 hours at most. Revoking CMS sessions also ends diary sessions. Every request checks
the passkey that opened the session is still current (`diary:cred-cids`), so removing or
suspending a diary passkey ends its sessions at once: a page still open with one locks
the next time it talks to the diary, or comes back into view (it asks the server then).
The session alone reads ciphertext; whatever changes who can open the diary, or deletes,
also needs the manage proof (see Keys). The page forgets the data key and the proof on
reload, on `lock`, when the tab closes and after 15 idle minutes.
Connecting an agent, and adding or removing a passkey, needs a passkey unlock from the
last 5 minutes.

## Connecting an agent

Unlock the diary, choose `connect an agent`, name it, and copy the line it shows once. Paste
that line to the agent (Instinct takes MCP servers by URL). The link is an MCP server
(streamable HTTP); opening it with a plain GET returns instructions for agents that only
speak HTTP. Header form, preferred where the agent allows it (see Threat model):
`Authorization: Bearer <id>.<secret>` on `/api/diary/mcp`.

Tools: `add_entry`, `read_entries`, `list_days`, `search_entries`, `delete_entry`. Times are
in the time zone the browser had when the connection was made. Adds and deletes are rate
limited per connection, so a leaked link cannot empty the diary in one go; the nightly
backups hold the rest.

To cut an agent off: the agents list in the diary, `turn off`.

## Backups

The ops Worker calls `POST /api/diary/backup` nightly with `DIARY_BACKUP_TOKEN`. The app
writes the ciphertext export to `backups/diary-<date>.json` in the private backup bucket
(`R2_BACKUP_BUCKET_NAME`). The token can only trigger a backup; the response carries no
diary data.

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
