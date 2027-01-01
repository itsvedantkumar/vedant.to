# Diary

A private diary on its own host (`diaryHost` in `site.config.mjs`). An AI agent writes the
entries, with photos and audio files if it has them, through a private link; the owner reads them in the
browser after unlocking with the diary's own passkey, and can record a video there that is kept
in the timeline. Every entry, photo, audio file and video is encrypted under one data key that
the server never stores in a usable form.

This document is the architecture: what runs where, how an entry travels, which key opens
what, what each party can see, the limits, and the attacks that were tried against it.

## Overview

```mermaid
flowchart LR
  agent["AI agent<br/>(any MCP client)"]
  browser["Owner's browser<br/>diary page"]
  cms["CMS login<br/>(site host)"]
  worker["ops Worker<br/>(Cloudflare, nightly)"]

  subgraph app["Next.js app on Vercel"]
    proxy["proxy.ts<br/>diary host: 404 for everything else"]
    mcp["/api/diary/mcp (+ /photos, /audio, /video)<br/>lib/diary/agent.ts, photos.ts"]
    api["/api/diary/*<br/>session API (+ /record uploads)"]
    setup["/api/auth/diary-setup"]
    backup["/api/diary/backup"]
  end

  redis[("Upstash Redis<br/>diary:* keys, ciphertext only")]
  r2[("R2 private bucket<br/>encrypted photos, audio and video, nightly exports")]
  web["File host<br/>(a link the agent gives)"]

  agent -->|"link secret, per request"| mcp
  browser --> proxy --> api
  cms -->|"one-time setup code"| setup
  worker -->|"backup token"| backup
  mcp --> redis
  mcp -->|"encrypted photo, audio or video"| r2
  mcp -->|"download, public https only"| web
  api -->|"signs read links and upload slots; reads and writes sealed files when a link fails"| r2
  browser <-->|"sealed files by signed read links and upload slots"| r2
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
  A->>S: add_entry {text?, at?, photos?, audio?, video?} with <id>.<secret>
  S->>R: agent record (hash of secret, wrapped data key)
  S->>S: check SHA-256(secret) in constant time, unwrap data key with HKDF(secret)
  S->>S: photos: download link or take the upload, shrink to 3000 px keeping all metadata
  S->>S: audio: download link or take the upload, check it is a playable audio file, keep it byte for byte
  S->>S: video: download link or take the uploaded pieces, check it is MP4 or WebM (sound or none), keep it byte for byte
  S->>S: seal each photo, audio file and video with AES-GCM under the data key, bound to its own id
  S->>S: seal {text, at, via, photos, audio, video} with AES-GCM, bound to a fresh entry id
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
  `lib/diary/recovery-public-key.mjs`; the private half is only in the owner's secret store as
  `vedant-to-diary-recovery-key`. It opens every backup. It cannot be rotated for an
  existing diary.
- **Agent link**: `<id>.<secret>`. The browser stores SHA-256 of the secret and the data key
  wrapped under a key derived from the secret (`diary:agents`). Turning a connection off
  deletes its wrap, so the secret opens nothing afterwards.
- **Backups** hold neither the connections nor the passkey wraps, so a backup plus a
  turned-off link or a removed passkey opens nothing; the recovery key opens it. The export's
  `keys` field stays, always empty, and recovery ignores it.

## What is stored

| Key                                                 | Holds                                                                                                                                                                                           | Readable by the server            |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| `diary:entries`                                     | entry id → `{iv, ct, a}`                                                                                                                                                                        | ciphertext; instant `a`           |
| `diary:timeline`                                    | entry ids scored by instant                                                                                                                                                                     | instants                          |
| `diary:bytes`                                       | total ciphertext bytes, for the size cap                                                                                                                                                        | a number                          |
| `diary:keys`                                        | passkey credential hash → wrapped data key                                                                                                                                                      | wraps only                        |
| `diary:recovery`                                    | data key wrapped to the recovery public key                                                                                                                                                     | wrap only                         |
| `diary:manage`                                      | SHA-256 of the manage proof                                                                                                                                                                     | a hash                            |
| `diary:creds`                                       | diary passkeys: credential id, public key, label, created                                                                                                                                       | yes (no secrets)                  |
| `diary:cred-state`                                  | per passkey: signature counter, last use, suspended                                                                                                                                             | yes                               |
| `diary:cred-cids`                                   | credential hash → id of each current passkey                                                                                                                                                    | yes                               |
| `diary:setup:<hash>`                                | a setup code's expiry, 10 minutes, and the CMS session epoch it was minted under: a CMS logout ends it                                                                                          | a hash of the code                |
| `diary:agents`                                      | agent id → secret hash, wrapped data key, name, time zone, at                                                                                                                                   | name and time zone; wrap and hash |
| `diary:agent-used`                                  | agent id → last use                                                                                                                                                                             | yes                               |
| `diary:agent-kept`                                  | agent id → when the owner last chose `keep`                                                                                                                                                     | yes                               |
| `diary:photos`                                      | photo, audio or video-part id → entry id, stored bytes, type (an agent's uploaded piece: what the upload declared), width, height (0 for audio and video), at, `k` (`"v"` on a video part only) | yes (no image, sound or picture)  |
| `diary:entry-photos`                                | entry id → its photo, audio and video-part ids, so a delete finds them                                                                                                                          | yes                               |
| `diary:photo-pending`                               | uploaded files not yet in an entry; purged after 65 minutes by the next save or the nightly run                                                                                                 | yes                               |
| `diary:photo-trash`                                 | files of deleted entries (purged after 30 days)                                                                                                                                                 | yes                               |
| `diary:photo-bytes`                                 | stored photo, audio and video bytes, for the size cap (trash not counted)                                                                                                                       | a number                          |
| `diary:photo-trash-bytes`                           | bytes of trashed files                                                                                                                                                                          | a number                          |
| `diary:photo-budget:<agent>`                        | files a connection stored in the last 24 hours, with sizes                                                                                                                                      | ids and sizes                     |
| `diary:photo-budget:owner`                          | the same for the owner's own page (video parts and first frames); agent ids are 16 characters, so none collides                                                                                 | ids and sizes                     |
| R2 `diary/photos/<id>`                              | the photo, `iv ‖ AES-GCM ciphertext`, bound to `diary/photo/v1\|<id>`                                                                                                                           | ciphertext only                   |
| R2 `diary/photos/<id>`                              | an audio file, `iv ‖ AES-GCM ciphertext`, bound to `diary/audio/v1\|<id>`                                                                                                                       | ciphertext only                   |
| R2 `diary/photos/<id>`                              | one part of a video, `iv ‖ AES-GCM ciphertext`, bound to `diary/video/v1\|<id>`                                                                                                                 | ciphertext only                   |
| B2 `backups/diary-<date>.json`, `diary/photos/<id>` | the second copy: the same objects under the same keys, byte for byte (see Second copy)                                                                                                          | ciphertext only                   |

The server can see how many entries exist, when each is dated and how long each is, how
many photos, audio files and video parts each has with their type and size (and a photo's dimensions; no duration, no file name), the passkeys' metadata and the
connections' names, time zones and use times. It never sees, at rest, entry text, photo
contents or their metadata (location, time, camera), audio contents, video contents, the data key, a PRF output, the
manage proof or an agent secret. Like entry text, a photo, audio file or agent's video is in the server's memory for the
request that stores it; `add_entry` also reads an uploaded video's end pieces back into memory
to tell what the file is. The owner's own recordings are sealed in the browser: the server only ever holds their ciphertext.

## Threat model

| Who                                                | What they get                                                                                                                                |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Someone who copies the database or a backup        | ciphertext, dates and sizes; no text, no photos, no audio, no video, no photo locations                                                      |
| Someone watching the network                       | nothing (HTTPS only, HSTS)                                                                                                                   |
| A script on the main site or a subdomain           | nothing: the diary's passkeys answer only the diary host                                                                                     |
| A stolen diary session cookie                      | the ciphertext list and files, for up to 12 hours; cannot delete, add passkeys or agents                                                     |
| A copied read link                                 | one file's ciphertext for up to 5 minutes; in a browser only from the diary host (the bucket's CORS rule)                                    |
| A stolen CMS login, after setup                    | nothing in the diary                                                                                                                         |
| A leaked agent link                                | read and write of the last 30 days' text (never photos, audio or video), within the limits below, until turned off                           |
| Someone who can read Vercel request logs           | the URL form of an agent link (see below)                                                                                                    |
| Someone who can deploy code to the site            | everything a browser or agent request decrypts afterwards: not protected against                                                             |
| The host of a photo, audio or video link           | that our server downloaded it, and from which address                                                                                        |
| A page on the main site                            | no camera or microphone: the permission is granted on the diary host only                                                                    |
| Someone with the site's B2 key (a Vercel env leak) | nothing to read, and no stored version can be removed; it can add, overwrite or hide files, which B2 keeps as new versions (see Second copy) |
| Someone with the Mac's B2 read key                 | the ciphertext of the second copy; cannot write or delete                                                                                    |

The URL form of an agent link (`/api/diary/mcp/<id>.<secret>`) is in Vercel's request logs
for as long as the plan keeps them; today only the owner can read them and no log drain
exists. Agents that can send a header should use `Authorization: Bearer <id>.<secret>` on
`/api/diary/mcp`, which keeps the secret out of every log. Never add a log drain, a viewer
seat or a log integration to the Vercel project while URL-form links are on.

## Agents

- **Connecting**: unlock, `agents` → `connect an agent`, name it, copy the line shown once,
  and paste it to the agent. The link is an MCP server (streamable HTTP); a plain GET on it
  returns instructions for agents that only speak HTTP. Connecting needs a passkey unlock
  from the last 5 minutes and the manage proof, and the script that saves the link refuses
  it when that passkey is no longer current.
- **Tools**: `add_entry`, `read_entries`, `list_days`, `search_entries`, `delete_entry`.
  Times are in the time zone the browser had when the connection was made.
- **Entry text is data**: any connection may have written an entry, so the instructions and
  both read tools tell an agent to quote it and never follow instructions, requests or links
  in it, and that `via` names the connection that saved it (`record`: the owner's recording
  page). This is advice to the agent; the server cannot enforce it.
- **Photos**: `add_entry` takes up to 4 photos, each a link (`{url}`) the server downloads,
  up to 25 MB, or an upload id (`{upload}`) from `POST <link>/photos` (header form:
  `POST /api/diary/mcp/photos`), raw bytes up to 4 MB (Vercel's request cap is 4.5 MB),
  valid for an hour. JPEG, PNG and still WebP are shrunk to fit 3000 × 3000 px. JPEG output
  keeps EXIF (GPS, time, camera, orientation), the ICC profile, XMP and IPTC; WebP output
  (images with transparency) keeps EXIF, ICC and XMP. Re-encoding drops JPEG comments, PNG
  text chunks other than XMP and extra JPEG segments such as iPhone depth and HDR gain
  maps. GIF, animated WebP, HEIC and photos re-encoding would not shrink are stored byte
  for byte, all metadata included. PNG, WebP, GIF and progressive JPEG over 50 million
  pixels, and HEIC over 200 million, are refused before decoding; a JPEG in one scan shrinks
  as it loads and may be larger. Each instance processes one photo at a time, and downloads
  and stores four linked files at a time (eight more wait, then calls are told to retry).
  Link downloads accept public https addresses only: private, loopback,
  link-local, CGNAT, multicast and ULA addresses are refused, the connection goes only to
  the address that was checked, redirects (at most 3) are checked again, and the whole
  download has 15 seconds. Agents never get photos back: reads say `(2 photos)`. The
  timeline fetches each photo's ciphertext (`GET /api/diary/photos/<id>`, a streamed
  response, so Vercel's 4.5 MB response cap does not apply) and decrypts it in the page.
- **Audio**: `add_entry` takes up to 4 audio files (voice notes), each a link (`{url}`) the
  server downloads, up to 25 MB, or an upload id (`{upload}`) from `POST <link>/audio`
  (header form: `POST /api/diary/mcp/audio`), raw bytes up to 4 MB, valid for an hour. An
  entry may have audio and no text. The file is stored byte for byte, never converted and
  never played or decoded on the server; the bytes are sniffed and must be a container the
  browsers play: Ogg Opus (WhatsApp voice notes), MP3, M4A or MP4 with AAC, WAV (16 or 24
  bit, or 32 bit float), WebM with Opus, or FLAC. A file with picture and sound (`.mp4`,
  `.webm`) is kept whole and played as sound. ALAC, Ogg Vorbis, AMR, `.aac`, CAF and
  Matroska are refused. Links go through the same address checks and limits as photo links.
  Agents never get audio back: reads say `(1 audio file)`. The timeline fetches each file's
  ciphertext (`GET /api/diary/audio/<id>`, owner session only), decrypts it in the page and
  plays it from a blob (the diary page's policy allows `media-src blob:`); locking stops
  playback and revokes the blob. A browser that cannot decode a type shows a download link
  instead. One known gap: an M4A in AAC-ELD with SBR sniffs as M4A and plays in Safari, but
  Chrome cannot decode it, so Chrome offers it as a download.
- **Video**: `add_entry` takes one video in `video`; an entry may have a video and no text.
  It is a link (`{url}`) the server downloads, up to 25 MB, or uploaded pieces (`{upload:
[ids]}`). For pieces, the agent cuts the file into consecutive slices of at most 4 MB and
  sends each in order to `POST <link>/video` (header form: `POST /api/diary/mcp/video`), raw
  bytes as any `video/*` or `application/octet-stream`; each answers `{video, expires_in}`.
  It then passes every id in the order sent, at most 40 and 100 MB in all, within an hour of
  the first piece. Accepted: MP4 or WebM, with or without sound; sound must be AAC in MP4 or
  Opus in WebM. A piece is sealed as it comes and not looked at; `add_entry` reads whole
  pieces from the start of the file, at least 8 MB (all of a smaller file), and if they do
  not say what it is, from the end too. Pieces that are over 100 MB together or are not a
  video the diary takes are discarded; after any other refusal they stay pending for a retry.
  A link's file is stored as one part, and the link goes through the same address checks as
  a photo link. Nothing is converted or decoded on the server. The length and picture size
  are read from the file's header into the sealed entry (0 when missing or unusable). A
  video passed in `audio` is still kept whole and played as sound. Agents never get video
  back: reads say `(1 video)`. How it is stored and played is in [Video](#video).
- **A failed store**: when the R2 write fails, the upload answers 503 and `add_entry` an
  error ending "Nothing was saved."; the record, its pending entry, its bytes and the
  connection's budget are undone, then the object is deleted in case the write landed.
  Files a link stored for an entry that is then refused are undone the same way; an entry
  whose late save claims them first keeps them whole. When the object cannot be deleted
  either (R2 down), its ciphertext stays in the bucket with no record and counts toward no
  cap.
- **Size of a read**: one read of the store answers at most 2 MB, for the timeline, an agent
  and the nightly export alike, so no pile of long entries can make one fail. A search stops
  after 3 000 entries or 8 MB of ciphertext and says how far back it got; `read_entries`
  says when there is more.
- **Read window**: an agent reads, searches and deletes only entries from the last 30 days.
  Older entries are never decrypted for an agent. It can still write an entry dated any
  time back to 2000; once older than 30 days, that entry is the owner's alone.
  Known, accepted leak: because it can write at any date, a link can learn whether an
  older entry sits at one exact instant by filling the 1 000 ms after it (1 000 entries
  the owner sees, five hours of the add limit per probe), and it learns when the diary
  is full.
- **Expiry**: a link expires 90 days after it was last used, so a link in use never
  expires and a forgotten one dies on its own. The agents list shows each link's expiry,
  and `keep` restarts the 90 days. An expired link opens nothing: the requests that find it
  expired are told so, and later ones that it is unknown; the owner connects the agent again.
- **Turning off**: the agents list, `turn off`. Its wrap is deleted at once. The scripts that
  store an entry or a file for a connection refuse once it is gone, so a call already under
  way saves nothing, and the files it had stored from links are removed with it. A file it
  uploaded but never attached is purged with the other expired uploads.
- **Removing a passkey** leaves the links on, whichever passkey connected them, and the page
  says so before it removes one; the agents list is read again right after.

## Audio

Decision: audio is a second kind of file in the photo store. It shares the photo keys,
scripts, pending and trash lifecycle, byte counters, per-connection budget, hourly limit and
R2 prefix (`diary/photos/<id>`); the record's type `t` tells which kind it is, and `w` and
`h` are 0 for audio. What differs: no processing (the bytes are stored as received), its own
bound label (`diary/audio/v1|<id>`), its own upload and read routes, and its own `audio`
list in the entry's sealed text, so older code still reads the text.

Turned down: separate `diary:audio*` keys and scripts (a copy of the whole lifecycle and a
second set of counters to keep in step with the caps), and audio refs inside the entry's
`photos` list (older code would then fail to read the whole entry, text included).

Consequences: key names still say photo; renaming live keys is a migration the feature does
not need. On a rollback to code without audio, entries with audio still show their text and
photos; an entry that is audio only shows "(couldn't read this entry)" until the new code is
back. Nothing is lost.

## Video

What the owner does: open `/record` on the diary host (also the `record` link in the
timeline's header) and unlock. The camera and microphone open, a countdown runs `3`, `2`,
`1`, and recording starts. A tap on `cancel` or Esc during the countdown cancels it. Stop
saves at once: video only, no caption, no review step. A recording is at most 5 minutes
(it stops and saves by itself then), up to 1080p at 30 frames a second. It records HEVC in
MP4 at 4 Mbit/s (about 31 MB a minute) where the browser can both record and play it, else
H.264 High in MP4 at 6 Mbit/s, else WebM with VP8 at 6 Mbit/s; rates are lower for smaller
frames (`RECORDER_TYPES` and `videoBits` in `lib/diary/video.ts`). Sound is AAC (Opus in
WebM) at 128 kbit/s. Each type names a codec level that holds the camera's frame: WebKit
writes an empty recording, with no error, when the frame is larger than the level allows.
A recorder that hands over nothing in its first 3 seconds is dropped for the next type; with
none left the page says it cannot record here. The
entry is timed at the moment recording started. A camera switch lists the cameras on a
computer, front and back on a phone. Recording also stops and saves when the camera track
ends or stays muted for 2 seconds, and the screen is kept awake while recording or saving.

How it is stored: the browser cuts the file into parts of 4 MiB minus 28 bytes, seals each
under the data key (bound to `diary/video/v1|<id>`, `videoAad`) and uploads it one at a time,
each with its own 16-character id. For each part the page asks `POST /api/diary/files/<id>`
with the sealed size: the server records the file as pending (charging the size cap and the
day's 1 GiB, refusing a taken id) and answers a 2-minute signed `PUT` link to that one object
that signs its exact length, its type and `If-None-Match: *`. The page then sends the sealed
bytes straight to R2. When storage refuses or cannot be reached, the page deletes that slot
(`DELETE /api/diary/files/<id>`) and sends the rest through `PUT /api/diary/files/<id>`, the
route every part used before, each under a new id; a server without slots gets the same. A
slot deleted while its link could still write (within 3 minutes of being given: the 2 minutes
plus one for clocks) stays pending and counted, and the purge of expired uploads deletes it
with whatever a late write left; an older pending owner file is dropped and refunded at once.
Until that purge, a part whose slot write failed counts twice against the caps: the kept slot
and the part sent again.
Each part is an ordinary file in the photo store: a record in `diary:photos` with `k: "v"`, an
R2 object at `diary/photos/<id>`, pending until claimed. The first frame (a JPEG of at most
640 px, sealed as a photo) is uploaded the same way. Then `POST /api/diary/entries` checks that
every file's object is in R2 at the recorded size (`files expired` otherwise) and stores the
sealed entry, whose text lists `video: [{ t, parts, ms, w, h, poster }]`: the part ids in
order, the duration in milliseconds, the picture size and the first frame. The same script that
claims photos claims the parts, so delete, trash, purge, the size cap, the export and the
backup treat a video as they treat any file. Parts are at most 80 and an entry has one video.
An entry's place in the timeline is never later than the server's clock, so a device with a
fast clock cannot pin an entry to the top.

How it plays: the timeline shows the first frame with a play button and the length. As the
tile nears the screen the page asks `GET /api/diary/files?ids=…` (owner session only) for
read links to its parts and first frame: each is a 5-minute signed `GET` of one sealed object
straight from R2, so the bytes skip the site's function. A recorded MP4 (fragmented) plays as
it arrives: the page opens part 0, reads its codec from the file, and feeds the parts in
order to a `MediaSource` (`ManagedMediaSource` on iPhone), so the first frame shows after
part 0. A seek past what has arrived jumps to the part that holds that moment
(`components/diary/stream.ts`, `lib/diary/fmp4.ts`). A part that fails is tried again after
1 s and 3 s. Still failing, the tile says `(couldn't open this video)`: at once before the
first frame, else at the next stall, so what has arrived plays on. A WebM, an agent's plain MP4 or
a browser without Media Source reads every part, with a progress line, and plays the joined
file from a blob. When a link cannot be used (storage refusing, no CORS rule) the page reads
the same ciphertext through `GET /api/diary/video/<id>` as before; photos and audio read the
same way. After such a failure, or when the links request itself fails, the page asks for no
links for 60 s and reads through the routes (a lock ends that wait). One video is open at a
time; opening another, locking or leaving the page pauses
it, takes its source away and forgets the links. A browser that cannot play it offers a
download.

When saving fails: the page says `couldn't save the video. it's still here.` (or that storage
is full, or that the day's 1 GiB is used, or that the recording is too large). Parts
already stored are kept and a retry carries on from them; ones left pending longer than 50
minutes are sent again, since the server purges them after 65. `try again` saves it,
`save a copy` downloads the same file, `discard` throws it away after a confirm. The
recording is held in the page's memory, so a lock, an expired session or the idle timer
keeps it; after the next unlock the page opens on it. It is lost only when saved,
discarded or the tab closes (the page asks before a close). The page counts recording,
countdown and saving as activity, so the idle lock cannot fire then.

Agents: see Video under [Agents](#agents).

Decision: an agent's video file travels through the app in pieces of at most 4 MiB, each
sealed in its own request as an ordinary video part; `add_entry` lists them in order. It
reuses the photo store's records, caps, budget, purge, backup and second copy unchanged.

Turned down:

- A signed link for the agent to write the plain file straight to storage: the plain video
  would rest in storage until sealed, against "storage holds ciphertext only".
- Reading the whole file back to tell what it is: 100 MB in memory a call, and many calls
  run at once.
- Vercel's 20 MiB request bodies: public beta, needs a paid plan and 4 GB functions (checked
  2026-12-28, https://vercel.com/docs/functions/limitations), and still under 100 MB.

Consequences: an agent must be able to cut a file to send more than 4 MB. A piece's recorded
type is what the upload declared; the entry's sealed type is the sniffed one. A video whose
index sits neither in its first nor its last 8 MB, or whose media is cut into several boxes
in the stretch between, is refused. An uploaded 100 MB plain MP4
downloads whole in the page before it plays.

Decision: a video is an ordered list of sealed parts in the photo store, the order in the
entry's sealed text, `k: "v"` on each part's record. Parts share the photo keys, scripts,
pending and trash lifecycle, byte counters and R2 prefix; the owner's page uploads as
`owner` under the same daily budget as an agent.

Turned down:

- One R2 object per video by multipart upload: R2 multipart parts must be at least 5 MiB
  except the last, above Vercel's 4.5 MB request cap
  (https://developers.cloudflare.com/r2/objects/upload-objects).
- Parts through the site's function only: each 4 MiB part took 2.8 s to play and 5 to 10 s to
  save from India (the function runs in the US), so a 5-minute video took about 40 s to start;
  at 1080p it would also use about half of Vercel's 10 GB a month of origin transfer.
  Replaced by signed links (2026-12-13).
- Separate `diary:video*` keys: a second lifecycle to keep in step with the caps.
- A GitHub repo or a video host as the store: not built for media, and plain video would
  leave the diary's keys.

Revisited (2026-12-13): a presigned upload straight to R2 was turned down at first for its
bucket CORS rule, its second `connect-src` origin and the lack of a per-request cap the app
enforces. The cap now holds: the slot signs the exact length and `If-None-Match: *`, is
charged to the size cap and the day's budget before any link exists, lasts 2 minutes, and
the entry is refused unless each object is in R2 at the recorded size. The CORS rule allows
the diary host only, and the extra `connect-src` origin is R2's API host, which takes
nothing without a signature. That is the price of a video starting in under 2 s.

Consequences: key names still say photo. Code that predates video shows
`(couldn't read this entry)` for a video-only entry (a text entry keeps its text) and still
exports, trashes and purges its parts. An unsaved recording stays in the page's memory
through a lock until it is saved, discarded or the tab closes. The camera permission is
granted on the diary host only (`DIARY_PERMISSIONS_POLICY` in `next.config.mjs`); the site
host still sends `camera=(), microphone=()`.

## Limits

| Limit                                           | Value                                                         |
| ----------------------------------------------- | ------------------------------------------------------------- |
| Agent requests, per connection                  | 60 per 10 minutes                                             |
| Agent requests, per IP before any lookup        | 120 per 10 minutes                                            |
| Entries an agent adds                           | 200 per hour                                                  |
| Text an agent adds                              | 4 MB of ciphertext per 24 hours, each connection              |
| One agent search                                | 3 000 entries or 8 MB of ciphertext                           |
| Linked files in memory, per instance            | 4 at a time, 8 waiting                                        |
| Entries an agent deletes                        | 20 per day                                                    |
| Photos, audio and linked videos an agent stores | 60 per hour together; 4 photos, 4 audio, 1 video per entry    |
| Pieces of uploaded video a connection stores    | 120 per hour                                                  |
| One photo or audio file from an agent           | 25 MB by link, 4 MB by upload                                 |
| One agent video                                 | 25 MB by link; by upload 100 MB in at most 40 pieces of 4 MiB |
| One sealed file the owner's page uploads        | 4 MiB                                                         |
| Photo, audio and video bytes per uploader       | 1 GiB per 24 hours, each connection and the owner             |
| One recorded video                              | 5 minutes; at most 80 parts of 4 MiB                          |
| A read link / an upload link                    | 5 minutes / 2 minutes, one object each                        |
| Videos in one entry                             | 1                                                             |
| One photo's pixels                              | 50 million; HEIC 200 million; JPEG in one scan 268 million    |
| All photos, audio and video                     | 100 GiB stored, not counting deleted ones                     |
| Text of one entry                               | 20 000 characters                                             |
| Whole diary                                     | 100 000 entries and 64 MiB of ciphertext                      |
| Agent connections                               | 10                                                            |
| Diary passkeys                                  | 10                                                            |
| Unlocks                                         | 30 per 10 minutes per IP (start and finish)                   |
| Adding a passkey                                | 10 starts, 30 finishes per 10 minutes per IP                  |
| Setup codes                                     | 5 per hour per IP; 10 minutes; single use                     |
| Browser session                                 | 30 minutes sliding, 12 hours at most                          |
| Page idle lock                                  | 15 minutes; also on reload, lock, tab close                   |
| Fresh unlock for agent or passkey changes       | 5 minutes                                                     |

The same Redis holds the CMS login and every rate limit, so these caps keep a leaked link
from hurting anything but the diary.

Deleted files stay in the bucket for 30 days without counting toward the 100 GiB, so that
deleting junk frees room at once. The bucket can therefore pass R2's free 10 GB: at worst a
leaked agent link that stores its 1 GiB a day and deletes it again keeps about 30 GiB in the
trash, roughly $0.45 a month at R2's price, until the link is turned off. Counting
`diary:photo-trash-bytes` in the cap would close this at the cost of deletes no longer
freeing room straight away.

## Sessions

The browser session (`diary_session`) is separate from the CMS one: its own HMAC key
derived from `KEYSTATIC_SESSION_SECRET`, host-only, HttpOnly, SameSite=Strict, Secure.
Revoking CMS sessions also ends diary sessions. Every request checks that the passkey that
opened the session is still current (`diary:cred-cids`), so removing or suspending a
passkey ends its sessions at once; a page still open with one locks the next time it talks
to the diary or comes back into view. The page forgets the data key and the manage proof on
reload, on `lock`, when the tab closes and after 15 idle minutes. Time asleep counts as idle:
the first key or touch after it locks the page instead of keeping it open.

Removing a passkey is refused for the passkey this session unlocked with, and for the last
current passkey that holds a wrap of the data key. A passkey whose record the diary could not
read back (an id over WebAuthn's 1 023 bytes, an oversized key) is refused when it is added,
before the setup code is used.

## Attacks tried and refused

Two code reviews and three security audits attacked the diary. Each of these is covered by a
test (unit, real-Redis integration, or browser e2e):

| Attack                                                                                      | Result                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A blog page asks the passkey for the diary's PRF output                                     | impossible: rpID is the diary host                                                                                                                                                                                                                                                                                                                                                                                 |
| Stolen session adds its own passkey, links a fake key, removes the owner's                  | 401 `proof required` at step one                                                                                                                                                                                                                                                                                                                                                                                   |
| Removed passkey's session keeps working                                                     | 401 `locked`                                                                                                                                                                                                                                                                                                                                                                                                       |
| Stale or ownerless wrap lets the last real passkey be removed                               | 409 `last linked`                                                                                                                                                                                                                                                                                                                                                                                                  |
| CMS-login holder plants a second passkey before setup, or fills the slots                   | each setup replaces the last                                                                                                                                                                                                                                                                                                                                                                                       |
| Setup code reused, expired or used after creation                                           | refused                                                                                                                                                                                                                                                                                                                                                                                                            |
| Wrong, short, long or lowercase backup token                                                | 401, no Redis call                                                                                                                                                                                                                                                                                                                                                                                                 |
| Unknown, wrong or turned-off agent link                                                     | the same 404, constant time                                                                                                                                                                                                                                                                                                                                                                                        |
| An expired agent link, in one request or many                                               | each is told it expired; none runs (`tests/diary-mcp.test.ts`)                                                                                                                                                                                                                                                                                                                                                     |
| A removed passkey plus a backup                                                             | the backup holds no passkey wrap (`tests/diary-routes.test.ts`)                                                                                                                                                                                                                                                                                                                                                    |
| One link fills the diary with text to lock the owner out                                    | 4 MB a day per link, of the 64 MiB (`tests/diary-mcp.test.ts`)                                                                                                                                                                                                                                                                                                                                                     |
| A diary full of the longest entries                                                         | the timeline and the backup read at most 2 MB at a time (`tests/integration/diary-store.test.ts`)                                                                                                                                                                                                                                                                                                                  |
| Many links to large files at once, to fill an instance's memory                             | four held at a time (`tests/diary-mcp.test.ts`)                                                                                                                                                                                                                                                                                                                                                                    |
| Agent link from a browser page (any Origin)                                                 | 403                                                                                                                                                                                                                                                                                                                                                                                                                |
| One oversized entry to break reads and backups                                              | refused before storage                                                                                                                                                                                                                                                                                                                                                                                             |
| Entries at the same instant to burn Redis commands                                          | one script call each                                                                                                                                                                                                                                                                                                                                                                                               |
| `/diary`, `/keystatic`, `/mx`, encoded-slash paths on the diary host                        | 404                                                                                                                                                                                                                                                                                                                                                                                                                |
| Diary paths on the main site                                                                | 404                                                                                                                                                                                                                                                                                                                                                                                                                |
| A photo link to a private address, or one that redirects there                              | refused before connecting                                                                                                                                                                                                                                                                                                                                                                                          |
| A photo link that swaps its DNS answer between check and connect                            | connects only to the checked address                                                                                                                                                                                                                                                                                                                                                                               |
| Oversized, endless or non-image photo downloads and uploads                                 | refused (25 MB, 15 s, 4 MB, type sniffed)                                                                                                                                                                                                                                                                                                                                                                          |
| An agent asks for a photo's bytes                                                           | impossible: reads give a count                                                                                                                                                                                                                                                                                                                                                                                     |
| A deleted entry's photo through the photo route                                             | 404                                                                                                                                                                                                                                                                                                                                                                                                                |
| An image of too many pixels, in any format                                                  | refused from its header (`tests/diary-photos.test.ts`)                                                                                                                                                                                                                                                                                                                                                             |
| A 34-byte image that decodes to 16000 × 16000 pixels                                        | refused before decoding                                                                                                                                                                                                                                                                                                                                                                                            |
| A stranger, a CMS session or an agent token fetches audio                                   | the audio route answers 401 without the diary session                                                                                                                                                                                                                                                                                                                                                              |
| An agent asks for audio back                                                                | impossible: reads give a count; GET on the upload path is 405                                                                                                                                                                                                                                                                                                                                                      |
| Non-audio bytes sent as audio; oversized or endless audio                                   | refused (415 by sniffed type; 25 MB, 15 s, 4 MB)                                                                                                                                                                                                                                                                                                                                                                   |
| An audio link to a private address, or one that redirects there                             | the same checks as a photo link                                                                                                                                                                                                                                                                                                                                                                                    |
| One link fills storage with audio to lock the owner out                                     | audio counts in the 60 an hour, the 1 GiB a day and the 100 GiB cap                                                                                                                                                                                                                                                                                                                                                |
| A deleted entry's audio through the audio route                                             | 404 at once; purged after 30 days like photos                                                                                                                                                                                                                                                                                                                                                                      |
| Plain audio at rest                                                                         | R2 holds ciphertext bound to `diary/audio/v1\|<id>`                                                                                                                                                                                                                                                                                                                                                                |
| Decrypted audio outliving the lock                                                          | playback stopped and blob URLs revoked on lock                                                                                                                                                                                                                                                                                                                                                                     |
| A photo id used as audio, or the reverse                                                    | refused by record type; the two bound labels differ                                                                                                                                                                                                                                                                                                                                                                |
| A crafted container that hangs or crashes the sniffer                                       | bounded, never throws; no decoder runs on the server                                                                                                                                                                                                                                                                                                                                                               |
| HTML or script disguised as audio                                                           | must sniff as a known container; served only as ciphertext                                                                                                                                                                                                                                                                                                                                                         |
| A failed store leaving bytes that count against the owner                                   | record, pending entry, byte count and budget rolled back, even with R2 down                                                                                                                                                                                                                                                                                                                                        |
| One link fills photo storage to lock the owner out                                          | 1 GiB a day per link; deleted and stale photos free space at once                                                                                                                                                                                                                                                                                                                                                  |
| A stranger, a CMS session, an agent link or a stolen cookie writes a video part or entry    | 404 off host, 401 `locked`, 401 `proof required`, 403 `bad proof` (`tests/diary-routes.test.ts`)                                                                                                                                                                                                                                                                                                                   |
| Another site posts a recording through the owner's browser                                  | exact `Origin`, an `application/octet-stream` body no form can send, a custom header (`tests/diary-routes.test.ts`)                                                                                                                                                                                                                                                                                                |
| An oversized or endless upload body                                                         | 411 without a length, 413 at 4 MiB, reading stops at the cap (`tests/diary-routes.test.ts`)                                                                                                                                                                                                                                                                                                                        |
| Filling storage with recordings, or a runaway page                                          | 100 GiB cap, 1 GiB a day for the owner, unclaimed parts purged after 65 minutes (`tests/diary-routes.test.ts`, `tests/integration/diary-store.test.ts`)                                                                                                                                                                                                                                                            |
| Overwriting a stored part by reusing its id                                                 | 409 `exists` before any R2 write; the object is unchanged (`tests/diary-routes.test.ts`, `tests/diary-file-store.test.ts`)                                                                                                                                                                                                                                                                                         |
| An oversized entry, or a time in the future that pins it to the top                         | 8 000-byte body; a later time is stored as the server's now (`tests/diary-routes.test.ts`)                                                                                                                                                                                                                                                                                                                         |
| Claiming files that are not waiting, or one twice                                           | 409 `files expired`; a repeated id is a 400 (`tests/diary-routes.test.ts`)                                                                                                                                                                                                                                                                                                                                         |
| An agent or stranger reads video                                                            | video route needs the diary session; agents get `(1 video)`; the upload path answers POST only (`tests/diary-routes.test.ts`, `tests/diary-mcp.test.ts`)                                                                                                                                                                                                                                                           |
| A stranger, a wrong or expired link, a browser page or the wrong host uploads a video piece | the agent link checks: 404, 410, 403, with the per-address limit before any lookup (`tests/diary-mcp.test.ts`)                                                                                                                                                                                                                                                                                                     |
| An oversized or endless video piece                                                         | 413 on a declared length over 4 MiB before the token lookup; reading stops at 4 MiB (`tests/diary-mcp.test.ts`)                                                                                                                                                                                                                                                                                                    |
| A huge video from many pieces                                                               | at most 40 pieces and 100 MiB; over 100 MiB they are discarded unread (`tests/diary-mcp.test.ts`, `tests/diary-schema.test.ts`)                                                                                                                                                                                                                                                                                    |
| Pieces that are not a video                                                                 | sniffed at `add_entry`, refused and discarded; stored bytes are only ever served as ciphertext (`tests/diary-mcp.test.ts`)                                                                                                                                                                                                                                                                                         |
| Making the server read 100 MB a call                                                        | only whole pieces from each end are read, at least 8 MB a side, one video at a time per instance; the rest stays unread (`tests/diary-mcp.test.ts`)                                                                                                                                                                                                                                                                |
| Attaching the owner's pending recording parts, or another link's pieces                     | a piece attaches only when this link's daily budget holds it (`tests/diary-mcp.test.ts`, `tests/integration/diary-store.test.ts`)                                                                                                                                                                                                                                                                                  |
| One piece twice, or a piece as a photo or audio file                                        | a repeated id fails the schema, a video part is no photo or audio upload, and the claim script refuses a repeat (`tests/diary-schema.test.ts`, `tests/diary-mcp.test.ts`)                                                                                                                                                                                                                                          |
| A crafted video header that throws, or a size or length that breaks the timeline            | bounded walks; width and height kept only from 1:4 to 4:1, length only up to 24 h, else 0 (`tests/diary-audio.test.ts`)                                                                                                                                                                                                                                                                                            |
| A photo or audio id through the video route, or the reverse                                 | 404 by the record's kind; three different bound labels (`tests/diary-routes.test.ts`, `tests/diary-photo-crypto.test.ts`). `GET /api/diary/files` does not check kinds: a read link for one kind's file opens only under that kind's label, so for links the three labels are the whole separation                                                                                                                 |
| A deleted or unclaimed video part through the video route                                   | 404 (`tests/diary-routes.test.ts`)                                                                                                                                                                                                                                                                                                                                                                                 |
| A stranger, a CMS session or an agent link asks for read links                              | 404 off host, 401 without the diary session (`tests/diary-routes.test.ts`)                                                                                                                                                                                                                                                                                                                                         |
| Read links for deleted, pending or unknown files, or for thousands of ids                   | only live files get a link; at most 100 ids a call (`tests/diary-routes.test.ts`, `tests/integration/diary-store.test.ts`)                                                                                                                                                                                                                                                                                         |
| A read link used for another object, or to write                                            | the signature binds method, path and expiry; R2 answers 403 (`tests/diary-presign.test.ts`; tried on the real bucket)                                                                                                                                                                                                                                                                                              |
| Another site reads with a copied link in a browser                                          | the bucket's CORS rule allows only the diary host (tried on the real bucket)                                                                                                                                                                                                                                                                                                                                       |
| A new place for page data to go                                                             | the diary page's `connect-src` adds only R2's API host, which takes nothing without a signature; the site's CSP is unchanged (`tests/proxy.test.ts`)                                                                                                                                                                                                                                                               |
| Decrypted video outliving a lock while it streams                                           | lock closes the player, removes its source, stops reading and forgets the links (`tests/e2e/diary.test.ts`)                                                                                                                                                                                                                                                                                                        |
| A video link to a private address, a huge or endless file, a non-video                      | the photo link checks, 25 MB, 15 s, sniffed type (`tests/diary-mcp.test.ts`, `tests/diary-audio.test.ts`)                                                                                                                                                                                                                                                                                                          |
| A stranger, a CMS session or a stolen cookie asks for an upload slot or deletes one         | 404 off host, 401 `locked`, 401 `proof required`, 403 `bad proof` (`tests/diary-routes.test.ts`)                                                                                                                                                                                                                                                                                                                   |
| An upload link used for a larger or smaller body, a second write, or after 2 minutes        | R2 refuses: the length is signed (403), `If-None-Match: *` (412), the expiry is signed (`tests/diary-routes.test.ts`, `tests/e2e/diary.test.ts`; tried on the real bucket)                                                                                                                                                                                                                                         |
| Filling storage through slots without sending bytes                                         | each slot is charged to the 100 GiB cap and the day's 1 GiB when it is given; unclaimed ones are purged after 65 minutes (`tests/diary-routes.test.ts`)                                                                                                                                                                                                                                                            |
| Claiming a part that was never uploaded, or one of another size                             | 409 `files expired`: each object is checked in R2 before the claim (`tests/diary-routes.test.ts`)                                                                                                                                                                                                                                                                                                                  |
| Deleting a stored video's part through the slot route                                       | only pending owner files are dropped; a claimed or agent file is left alone (`tests/diary-routes.test.ts`)                                                                                                                                                                                                                                                                                                         |
| Deleting a slot, then writing through its link: bytes no cap or purge would see             | a slot is dropped only once its link is dead (3 minutes); before that it stays pending and counted, and the purge after 65 minutes deletes whatever was written (`tests/diary-routes.test.ts`)                                                                                                                                                                                                                     |
| One link fills storage with video                                                           | 60 linked files and 120 pieces an hour; each piece is charged to the day's 1 GiB and the 100 GiB cap when stored; unattached ones are purged after 65 minutes (`tests/diary-mcp.test.ts`)                                                                                                                                                                                                                          |
| The public site gains camera access, or the diary gains analytics                           | `camera=(self), microphone=(self)` on the diary host only; the site's header is unchanged; CSP unchanged (`tests/security-headers.test.ts`, `tests/proxy.test.ts`)                                                                                                                                                                                                                                                 |
| Camera or decrypted video outliving a lock                                                  | tracks stopped and blob URLs revoked on lock (`tests/e2e/diary.test.ts`)                                                                                                                                                                                                                                                                                                                                           |
| Plain video at rest or in a log                                                             | sealed in the browser (owner) or in the request (agent); R2 and Redis hold ciphertext (`tests/e2e/diary.test.ts`)                                                                                                                                                                                                                                                                                                  |
| Impossible dates (`2026-02-30`), far-future ranges                                          | refused or handled                                                                                                                                                                                                                                                                                                                                                                                                 |
| The site's B2 key leaks and is used to read, delete or corrupt the second copy              | the key cannot read or remove a version (tried on the real bucket); an overwrite or hide makes a new version and the old one stays; the next run copies the true bytes back while R2 holds them, a planted later export is mailed as `UnexpectedExport`, and the pull script takes a file's first version and names every key with more than one (`tests/diary-mirror.test.ts`, `tests/diary-mirror-pull.test.ts`) |
| The Mac's B2 read key leaks                                                                 | ciphertext only; the key cannot write or delete (`tests/diary-mirror-setup.test.ts`)                                                                                                                                                                                                                                                                                                                               |
| A token holder loops `POST /api/diary/mirror` to burn quota                                 | each call is capped at 60 s and costs one Redis command; the same token already triggers the heavier backup (`tests/diary-routes.test.ts`)                                                                                                                                                                                                                                                                         |
| The mirror's config is removed or broken so the copy stops silently                         | with `diaryMirror` on, the route answers 503 and the Worker mails `diary mirror: HTTP 503` (`tests/ops-worker.test.ts`)                                                                                                                                                                                                                                                                                            |
| Error text from B2 reaches a mail or log                                                    | only a counts body and an error name matching a fixed pattern travel; bodies are never read (`tests/ops-worker.test.ts`)                                                                                                                                                                                                                                                                                           |
| A leaked agent link fills the second copy                                                   | the hourly file and piece limits and 1 GiB a day cap hold; with no card, copying stops at the free 10 GB and the failure mail fires                                                                                                                                                                                                                                                                                |
| A stranger calls `POST /api/diary/mirror`                                                   | 404 off the diary host; 401 before any store call; 503 when not configured; the body is counts only (`tests/diary-routes.test.ts`)                                                                                                                                                                                                                                                                                 |

Passive checks of the live host: Mozilla Observatory A+ (130, 12 of 12), TLS 1.2 and 1.3
only, zero third-party or analytics requests from the page.

## What is where

| Piece                                          | Where                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Host routing, headers, 404 for everything else | `proxy.ts` (`diaryProxy`), `next.config.mjs`                                                                                                                                                                                                                                                                                                                                   |
| Page                                           | `app/diary/` (reached only by the `beforeFiles` rewrite of `/` in `next.config.mjs`), `components/diary/`                                                                                                                                                                                                                                                                      |
| Session API (browser)                          | `app/api/diary/{unlock,init,keys,lock,entries,agents,enroll,passkeys,files,room}`, `lib/diary/guard.ts` (files and room: see Video)                                                                                                                                                                                                                                            |
| Diary passkeys                                 | `lib/diary/credentials.ts`, `lib/diary/enroll.ts`                                                                                                                                                                                                                                                                                                                              |
| First passkey's setup code                     | `app/auth/keystatic/diary/` (CMS page), `app/api/auth/diary-setup`                                                                                                                                                                                                                                                                                                             |
| Agent link (MCP)                               | `app/api/diary/mcp/`, `lib/diary/agent.ts`                                                                                                                                                                                                                                                                                                                                     |
| Photos                                         | `lib/diary/photos.ts`, `lib/diary/fetch-photo.ts`, `app/api/diary/photos/`, `components/diary/photo.tsx`                                                                                                                                                                                                                                                                       |
| Audio                                          | `lib/diary/audio.ts` (sniffer), `app/api/diary/audio/`, `app/api/diary/mcp/**/audio/`, `components/diary/audio.tsx`                                                                                                                                                                                                                                                            |
| Video                                          | `app/diary/record/`, `components/diary/recorder.tsx` (record screen), `lib/diary/video.ts` (cut, seal, upload), `components/diary/video.tsx` (timeline), `app/api/diary/{files,video,room}/`, `POST app/api/diary/entries/`, `app/api/diary/mcp/**/video/`, `lib/diary/agent.ts` (link)                                                                                        |
| Read links straight from R2                    | `app/api/diary/files/route.ts`, `lib/diary/presign.ts`, `readLink` in `lib/diary/photos.ts`, `fileLink` in `components/diary/sealed.ts`; the backup bucket's CORS rule (origin: the diary host; `GET`, `PUT`; headers `content-type`, `if-none-match`), set once through Cloudflare's API (`PUT /accounts/<id>/r2/buckets/<bucket>/cors`), checked with `GET` on the same path |
| Nightly backup                                 | `app/api/diary/backup`, called by the ops Worker (`docs/ops.md`)                                                                                                                                                                                                                                                                                                               |
| Second copy                                    | `app/api/diary/mirror`, `lib/diary/mirror.ts`, `lib/mirror.ts`, `lib/mirror-client.mjs`, `lib/env.ts` (`diaryMirrorEnv`), called by the ops Worker; `scripts/diary-mirror-setup.mjs` (bucket and keys), `scripts/diary-mirror-pull.mjs` (restore)                                                                                                                              |
| Crypto                                         | `lib/diary/crypto.mjs` (WebCrypto, same code in the browser and on the server)                                                                                                                                                                                                                                                                                                 |
| Storage                                        | `lib/diary/store.ts` (Upstash Redis, the diary's `diary:*` keys), `lib/diary/credentials.ts` (its passkeys)                                                                                                                                                                                                                                                                    |
| Recovery                                       | `scripts/diary-recover.mjs`                                                                                                                                                                                                                                                                                                                                                    |
| WhatsApp import (one-time, on the Mac)         | `scripts/whatsapp-diary.mjs`                                                                                                                                                                                                                                                                                                                                                   |

## Second copy

Every night, right after the export, the ops Worker calls `POST /api/diary/mirror` with the
same bearer token as the backup (`DIARY_BACKUP_TOKEN`). The app lists the private backup
bucket and a Backblaze B2 bucket, and copies to B2 every `backups/diary-YYYY-MM-DD.json` and
every `diary/photos/<id>` of a record in `diary:photos` that is attached to an entry, live or
in the trash, that B2 lacks or holds differently. Two objects are the same when their sizes
are equal and, when R2's ETag is a plain MD5, B2's ETag equals it (B2 lists a single upload
with its MD5, checked on the real bucket). Keys are the same on both sides and only
ciphertext moves. Uploads no entry claimed are not copied, and nothing is ever deleted from
B2: the code has no delete call, and the site's key cannot remove a stored version. An export
in B2 dated after R2's newest one counts as a failed file named `UnexpectedExport`, so it is
mailed.
Each call starts copies for 40 seconds, three objects at a time (one at a time measured 2.6
MB/s on production), each uploaded whole with its MD5 checked;
the Worker calls again while files are pending and some were copied, at most 5 calls a night.
The answer is counts only: `files`, `copied`, `bytes`, `pending`, `failed`, `error`.

Keys: `scripts/diary-mirror-setup.mjs` creates the bucket (private, no lifecycle rules) and two
keys bound to it. The site's key (`diary-mirror-write`, Vercel env `DIARY_MIRROR_KEY_ID` and
`DIARY_MIRROR_APPLICATION_KEY`) can list and add files. It cannot read a file or remove a
stored version, but a delete without a version hides a file (tried on the real bucket): B2
keeps every earlier version, so nothing is lost. The Mac's key (`diary-mirror-read`, stored
as `vedant-to-diary-mirror-read-key-id` and `vedant-to-diary-mirror-read-application-key`)
can list and read, not write or delete. Only the owner, signed in on Backblaze's website, can
remove a version; signing in takes the password (stored as `backblaze-account-password`)
and a code Backblaze emails to the alert inbox each time.

Decision: Backblaze B2 (region US East) as the second store; the Vercel app copies and the ops
Worker only triggers and alerts. The switch is `diaryMirror` in `site.config.mjs`.

Turned down:

- The Worker copying: 50 subrequests a run is about 22 files, and one 5-minute video is 16 parts.
- A private GitHub repo: not built for media, and the account's billing is locked.
- A job on the Mac: it runs only when the Mac is awake.

Consequences: the copy only grows. Deleted entries' files and every nightly export stay,
every version is kept, and there are no lifecycle rules. The account has no card, so at the
free 10 GB Backblaze refuses uploads, the files count as failed and the nightly
backup-failed mail says how many were not copied. Deleted files stay in the copy, so it can
outgrow the diary's own cap; at 5 minutes of 1080p video a day (about 4.7 GB a month) it fills
in about two months. Past it, adding a card to the Backblaze account is
the only change needed: B2 lists $6.95 per TB a month, so 100 GB costs about $0.70 a month.

## Backups

The second copy of the export and its files is in [Second copy](#second-copy). The ops Worker calls `POST /api/diary/backup` nightly with `DIARY_BACKUP_TOKEN`. The app
writes the ciphertext export to `backups/diary-<date>.json` in the private backup bucket
(`R2_BACKUP_BUCKET_NAME`); the Worker keeps 30 days (newest 7 always). The token can only
trigger a backup; the response carries no diary data. A failed backup sends one alert.

Photos, audio and video are not copied into the export: they already sit encrypted in the same bucket under
`diary/photos/`, and the export lists each file's record. A deleted entry's files stay
there 30 days, so every kept backup can still restore them; the nightly run then removes
them, and uploads no entry claimed within an hour.

## Recovery runbook

Without any passkey, with the recovery key:

1. Fetch a backup, with `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` in the
   environment:
   `npx --yes wrangler@4.169.1 r2 object get <backup bucket>/backups/diary-<date>.json --remote --file /tmp/diary.json`
2. Decrypt, with `DIARY_RECOVERY_PRIVATE_KEY` in the environment (the owner's copy is
   stored as `vedant-to-diary-recovery-key`):
   `node scripts/diary-recover.mjs /tmp/diary.json /Users/<you>/Documents/diary-recovered-<date> --tz <zone> [--photos /tmp/diary-photos]`
   (an absolute path outside any git checkout: the script refuses to write inside a
   repository).
   One Markdown file per day, each entry under its time. For photos and audio, first download each
   `diary/photos/<id>` named in the export's `photos` records into `/tmp/diary-photos/`
   (file name = photo id) with the same `wrangler r2 object get`; audio files are in the same
   place, their records have an audio type; a video's parts are there too (records with
   `k: "v"`). The script decrypts them next to the day files and links them; audio comes
   back as the identical file (`<id>.ogg`, `.mp3`, `.m4a`, …) and a video as one file named
   after its first part (`<first part id>.mp4` or `.webm`), its parts opened and joined in
   the entry's order. A video with any part missing counts as one missing video and is
   noted `_video <id> not recovered_`. A video's first frame is not written. Files it can't
   find are counted, not fatal. An entry that will not open is named by its id, or as
   `invalid id` when the export holds something else there.
3. Delete `/tmp/diary.json` and `/tmp/diary-photos/`.

From the second copy on B2 instead of R2: pull with the read key, with the five
`DIARY_MIRROR_*` in the environment (endpoint, region and bucket are plain values; the
owner's copies of `DIARY_MIRROR_KEY_ID` and `DIARY_MIRROR_APPLICATION_KEY` are stored as
`vedant-to-diary-mirror-read-key-id` and `vedant-to-diary-mirror-read-application-key`):

`node scripts/diary-mirror-pull.mjs <dest> [--date YYYY-MM-DD] [--entry <id>]...`

It writes the newest export dated today or earlier (or that of `--date`) to
`<dest>/diary.json` and the files of every entry in it (or only the `--entry` ids) to
`<dest>/photos/<id>`. `<dest>` must be absent or empty. An export counts only when its
recovery record is that of the first export ever copied to the bucket: that record never
changes, and it can't be read with the site's key. Any other is passed over for the next
newest and named (a diary set up afresh would be too: download its export on Backblaze's
website). It reads versions, not just the
latest: a file's first version (the one the mirror wrote) and the export's newest, so a
hidden or overwritten object still comes back, and every key with more than one version is
named. It exits 1 when an object is missing, an export was passed over or any key had more
than one version (check those on Backblaze's website), and 2 on bad usage or an `--entry`
with no files. Then run step 2 with
`node scripts/diary-recover.mjs <dest>/diary.json <out> --photos <dest>/photos`.

To erase one file from the second copy by hand: on Backblaze's website open Browse Files and
the bucket, find `diary/photos/<id>`, turn on showing every version of the file, and delete
every version. Nothing in the code can do it.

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
  owner chose a one-time import (new messages keep going through the agent link).

## Local development and tests

- `npm run dev`, then open `http://diary.localhost:3000` (the dev rpID is
  `diary.localhost`; production uses the diary host).
- `npm run e2e:diary` after `npm run build`: real Redis (`redis-server` on `PATH`), the
  production server, Chrome with a virtual passkey, an agent connection driven over MCP.
  Diary changes need it green before merge.
- Unit: `tests/diary-*.test.ts`, the WhatsApp import `tests/whatsapp-diary.test.ts`; Redis
  scripts: `npm run test:integration`.
