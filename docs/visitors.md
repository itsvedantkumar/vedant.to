# Visitors

The analytics page ([admin.md](admin.md)) counts readers: real other people who did
something on the site. Each visitor is labelled once, by the server, at the visit; the label
lives on the visitor's PostHog person and the page only reads it, so the page and PostHog's
own charts agree. Nothing is typed or kept by hand.

## Map

| Screen          | Where                                                   | Shows                                                                                                                                                                                                                         |
| --------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Left-out line   | under the range picker                                  | `left out: N visitors that were you · M automated`, a link `K quick looks` to their list, and `U not labelled yet` while some visitors have no label. `include mine` counts the owner's visits again.                         |
| Cards           | `/dashboard/analytics`                                  | Visitors, views, sources, pages and the four group cards (`how often they come`, `what they come for`, `how well they read`, `what network they’re on`), counting readers only. A bar opens the visitors list for that group. |
| Latest visitors | `/dashboard/analytics`                                  | The newest five, then `all N visitors →`.                                                                                                                                                                                     |
| Visitors list   | `/dashboard/analytics/visitors?range=&me=&group=&kind=` | One row per visitor: place, device, network and arrival first, then its name, one tag, visits, pages, what they read, last seen. `kind=quick` lists quick looks. The first 200 rows.                                          |
| One visitor     | `/dashboard/analytics/visitors/<id>`                    | Place, device, network and arrival first (one place; what each address database says behind a tap), then everything else known, and each visit: pages, time, read depth, outbound clicks, copied text, recording link.        |

Automated visitors are left out of every number and never shown as a group. The owner's
rows appear only with `include mine`, tagged `you`; another browser on a line the owner
used this week is counted and tagged `your wifi`.

## Decision

- **Requirements:** one reader (the owner, mostly on a phone), a few hundred visitors, free
  tiers only, kept running by agents. No manual address lists, no names, no personal links.
  The page and PostHog's own charts must show the same people, and every number must be
  recountable from raw events.
- **Chosen:** the server labels a visitor when it visits (`lib/visitors/stamp.ts`, from the
  proxy's page view and from the page script's reports to `/api/seen`) and writes the label
  on its PostHog person. The admin page reads labels and never decides who counts; nothing it
  writes is read back to decide that. PostHog stays the only store of visitor data. Redis
  holds a 30-day cache of network lookups, two daily counters and the addresses the owner
  visited from this week. `scripts/visitor-labels.mjs` recounts every label from raw events.
- **Rejected:** keeping the page's census of every visitor and only adding a one-way save. It
  still re-decides everyone on every load, so two copies of one decision drift: on 19 Dec a
  reader vanished from every card because a stale stored `you` was read back while the census
  no longer called it the owner.
- **Rejected:** a Hog transformation inside PostHog that labels each event. It cannot call
  proxycheck, so it cannot tell a data centre from a home line.
- **Rejected:** a label written by the browser. It cannot know the network or verify the
  owner mark, and anyone can forge it with the public token.
- **Rejected:** PostHog cohorts as the source of the page's numbers. They recalculate once a
  day. The cohorts exist (see PostHog setup) for work inside PostHog.
- **Rejected:** our own table of visitors. A second copy of personal data to secure and back
  up.
- **Left out of PostHog on purpose:** surveys, `identify` with a name or email, group
  analytics, feature flags, PostHog's built-in dashboards and retention reports, a location
  prompt or any other permission prompt, cookieless mode and address anonymising.

## Rules

`kindOf` in `lib/visitors/kind.mjs` decides; the stamp, the relabel script and the tests share
it. The first rule that matches wins:

1. **You** (`you`): the browser carries a valid owner mark (see Data). Nothing else makes a
   visitor the owner.
2. **Automated** (`automated`): the network is a data centre and the visitor never clicked.
3. **Quick look** (`quick look`): the visitor did nothing: one page, under 30 seconds of
   visible time, no click, never came back.
4. **Reader** (`reader`): everyone else. A reader stayed 30 seconds, clicked, opened a second
   page or came back. A data-centre visitor is a reader only after a click.

What the visitor did is a level, kept in the `vd` cookie and raised, never lowered:
`c` clicked, `s` stayed 30 visible seconds, opened a second page or came back, `0` none
reported. The page script reports a level when it rises (`lib/visitor-report.ts`), one
report at a time, each with the WebRTC addresses its page load found. A return visit (a
valid `vid` cookie) counts as `s`: the proxy raises `vd` when there is one and sets `vr=1`
(HttpOnly), which `/api/seen` reads as `s`.

The **recount rule** (what `scripts/visitor-labels.mjs` checks): owner: the `owner` of the
id's latest stamped event (a `server_pageview` or `visitor_report` carrying `kind`), as the
visit reads the mark now; an id never stamped falls back to the old person flag
`$internal_or_test_user`. `c`: an `$autocapture`, or a `visitor_report` with `did = c`. `s`:
two `$pageview`s, two `server_pageview`s, two distinct days, a `visitor_report` with
`did = s`, or, only for an id with no `visitor_report` at all (history from before reports),
30 seconds between first and last activity: that span is wall clock, while a reporting
browser's stay is 30 visible seconds. Network: the stored `net_kind`.

- **Your wifi** (`your_wifi`): not the owner, on a home or office line, from an address the
  owner's marked browser visited from in the last 7 days. Mobile data, VPNs, relays and data
  centres never count: many strangers sit behind one such address. Counted as a reader or a
  quick look like anyone else; only the tag differs.
- **Network kind**, from a proxycheck answer, first match wins: a named VPN or relay
  operator → `vpn`; hosting → `data-centre`; VPN, proxy or Tor flagged → `vpn`; wireless →
  `mobile`; residential or business → `line`; else `unknown`. Behind a VPN or a data centre,
  a WebRTC address the page script found decides instead when it reads as anything else
  (`via_*` keeps the hiding network). Names are lowercased, with legal words dropped
  (`limited`, `pvt`, `inc` …) and a few big carriers shortened; at most 60 characters.
- **Loyalty**, by distinct days with events, all-time: 1 `first-time`, 2 `came-back`, 3 or
  more `regular`.
- **Reads:** the section (first path segment) with the most seconds read; with no timings,
  the alphabetically first viewed section; else `home`.
- **Depth:** `end` when a page other than `/` was read to 90% or more for 30 seconds or more;
  else `glance` under 15 seconds read in total; else `part`.
- **Range:** it picks who counts (anyone seen in it); the facts about each person are
  all-time. The period before the range is read too, because the headline cards compare
  with it.
- **Place** (`placeOf`): one place, by vote of three address databases: PostHog's GeoIP,
  Vercel's edge and the stored network's place (proxycheck). Each was the odd one out for
  some readers; proxycheck once put a Delhi reader 1,765 km away. A city is shown when two
  put the address within 50 km of each other (`PLACE_AGREE_KM`; without a point, the same
  name in the same country). A city only one names reads `≈ <city>`, unless another puts
  the address in another state or country. An agreed city takes a state or country name
  from the other database only where their codes agree. When the cities clash,
  the state two agree on reads `<region>, city unknown`, else the country two agree on, else
  `somewhere`; `, <cc>` is added when abroad. On mobile data even an agreed city reads
  `≈ <city>`: it is the carrier's hub. Behind a VPN whose real address the visit found, only
  proxycheck's place for that address counts. A district in brackets is dropped. A
  visitor's page shows what each database says behind a tap.
- **Device name** (`deviceWords`), as precise as the browser allows. An iPhone by its screen
  size, every model of that size named (`iphone 16 pro / 17 / 17 pro`): Safari never
  reports the model. A Mac that reports more than one touch point is an iPad. A Mac by its
  chip when the GPU string names it (`mac (m3 pro)`). An Android device by the model its
  browser reports (`android phone (pixel 9)`). Everything else by system: `windows pc`,
  `linux pc`, `chromebook`, else phone, tablet or computer.
- **Probably also** (`linkVisitors`): two ids with the same browser fingerprint and either a
  shared address (as the site or WebRTC saw it) or the same home or office line stay two
  rows, each naming the other `probably also`. They are never merged. iPhones and iPads of
  one model share a fingerprint, so there the shared address is required. The owner's ids
  link only to each other. A row names at most the 50 nearest.
- **Name** (`visitorName`): a short name that stays the same on every load
  (`quiet-otter`), picked from two lists of 64 kind, neutral words by a hash (FNV-1a) of the
  PostHog id. 4,096 names, so two visitors can share one; the visitor's page also shows the
  id itself.

## Parts

| Part                                                              | Owns                                                | Others reach it by                                               | When it fails or is slow                                                                                    |
| ----------------------------------------------------------------- | --------------------------------------------------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Proxy page view (`proxy.ts`, `lib/posthog/capture.ts`)            | the server's page view; labels a scriptless browser | every page request, inside `waitUntil`                           | Logged by error name; the page is unaffected.                                                               |
| Report endpoint (`app/api/seen/route.ts`)                         | labels a browser whose page script runs             | `POST /api/seen` from the page script, keepalive                 | `204` and nothing written; the next report or page view labels it.                                          |
| Stamp (`lib/visitors/stamp.ts`, `kind.mjs`)                       | the kind, the network, `your wifi`                  | `stampOf`                                                        | Lookups and Redis get 5 s; past that, or on an error, the kind rests on the owner mark and the level alone. |
| Page script (`instrumentation-client.ts`, `lib/visitor-facts.ts`) | device facts, reports                               | PostHog's `/mx`, `/api/seen`                                     | Swallowed; the page is unaffected; facts go out on the next visit.                                          |
| Owner mark (`lib/auth/session.ts`, `lib/analytics.ts`)            | "this browser is signed in to admin"                | set at passkey sign-in, cleared at sign-out                      | Unmarked, the owner's browser counts as a visitor until the next sign-in.                                   |
| PostHog                                                           | events, persons, labels: the source of truth        | `cachedHogQL` / `runHogQL` (`lib/posthog/query.ts`), capture API | Each card shows `PostHog didn’t answer, try again in a minute.`; nothing is lost.                           |
| Read (`lib/visitors/read.ts`, `cards.ts`, `labels.ts`)            | the page's numbers, from three queries joined by id | `readVisitors`, cached 60 s in memory                            | The cards that need it show the error line; the others render.                                              |
| proxycheck (`lib/visitors/network.ts`)                            | the network of an address                           | `lookupNetworks`, 4 s limit, cached 30 days                      | No `net_*` labels that visit; a visitor with no known network is a reader or a quick look by what it did.   |
| Redis (`lib/redis.ts`)                                            | lookup cache, daily counters, owner addresses       | `lib/redis.ts`                                                   | No lookups and nobody `your wifi` that visit; sign-in and the pages work as before.                         |
| Group save (`lib/visitors/groups.ts`)                             | PostHog's copy of the four groups                   | `saveGroups` after a dashboard read                              | Logged; the page is right anyway; retried on the next load.                                                 |
| `scripts/visitor-labels.mjs`, `scripts/posthog-setup.mjs`         | the recount and relabel; PostHog's filters, cohorts | run by hand                                                      | Prints what failed; safe to run again.                                                                      |

Signed out, the pages redirect to sign-in and PostHog is not asked. A malformed or unknown
visitor id is the not-found page.

## Data

- **Events and persons** live in PostHog, recorded on production deploys only; every visitor
  gets an anonymous profile. They are kept a year on the free plan; there is no second
  copy. The page holds query answers in memory for 60 seconds only.
- **Person properties**, one writer each:

  | Writer                                    | Keys                                                                                                                                                                                                                                                                                         |
  | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | Server stamp, at the visit                | `visitor_kind`, `your_wifi`, `net_ip`, `net_name`, `net_kind`, `net_asn`, `net_org`, `net_city`, `net_region`, `net_country`, `net_cc`, `net_rc`, `net_lat`, `net_lon`, `via_name`, `via_kind`, `real_ip`, `scripted` (reports), `$raw_user_agent`, `accept_language`, `edge_*` (page views) |
  | Page script                               | device facts (below), `intl_zone`                                                                                                                                                                                                                                                            |
  | PostHog                                   | `$os`, `$browser`, `$device_type`, `$screen_*`, `$geoip_*`                                                                                                                                                                                                                                   |
  | Admin page, one-way, never read to decide | `visitor_loyalty`, `visitor_reads`, `visitor_depth`, `visitor_source`                                                                                                                                                                                                                        |

  Writes use the public project token, not the personal key. The relabel script removed the
  old `visitor_mine`, `visitor_why` and `visitor_script`.

- **Events the server sends:** `server_pageview` (with `did`, `scripted`, and `kind`, `owner`
  when stamped) for each page a reader requests, and `visitor_report` (with `did`, `kind`,
  `owner`, `webrtc_ips`) for each report. A browser whose script has reported is labelled
  by its reports only, so a VPN reader's network does not flip between page view and report.
- **Owner mark:** the cookie `own` on the site's domain, HttpOnly, 400 days, set when a
  passkey sign-in succeeds on the admin host, or on any admin page load from a browser with a
  current session but no mark (`markOwner` in `proxy.ts`), and cleared at sign-out. It holds a token signed
  with `KEYSTATIC_SESSION_SECRET` (`signOwnerMark`) whose `sub` differs from a session's, so
  it opens nothing and a session token is not a mark. A forged or expired mark is ignored.
  A mark is not revoked from the server: signing out clears it on that browser only, and
  rotating the secret clears every mark. So a page load racing a sign-out can leave a mark,
  and a copied session cookie, used before it expires, earns one: both only label visits.
- **Self-labelling (accepted):** the public token in every browser can write any person
  property on that browser's own person, so a visitor who uses the console can label
  themselves, for example as `you`, and leave the counts. It touches no one else's record
  (ids are random and never shown), and the old `own=1` cookie allowed the same. Decided
  19 Dec 2026 not to sign labels.
- **Text a browser wrote** (paths, user agents, device words, referrers) is read at most 500
  characters long (`TEXT_MAX` in `lib/posthog/query.ts`), in the queries and again in the
  page; the longest in use on 31 Dec 2026 had 292. One visitor's maps hold at most 1,000
  pages. The relabel script prints a stored label no version ever wrote as `(other)`.
- **One read** holds the newest 5,000 ids seen in the range or the period before it; labels
  and arrivals are read for those ids only. Reaching the limit logs
  `analytics: only the newest 5000 visitors were read`.
- **Excluded pages** (`UNTRACKED_PREFIXES` in `lib/analytics.ts`: admin, APIs, `/whisper`)
  send no event, and no other event names one: the server's page view says `$direct` for such
  a referrer, and the page script takes the page before, the session's first page, referrers
  and heatmaps of such a page out of each event. Recording starts again about a second after
  the next page is shown.
- **Owner addresses** (`lib/visitors/owner.ts`): the address the platform saw
  (`x-vercel-forwarded-for`, never a header the client sets) on each visit of a marked
  browser, at sign-in and on each signed-in load of the analytics pages. Kept in Redis 7
  days (`visitors:owner-line:<ip>`), renewed each time; only public, well-formed addresses.
  The write waits at most 1 second.
- **Report endpoint** (`POST /api/seen`): only same-site requests (`Sec-Fetch-Site`) with a
  JSON body of at most 512 bytes holding a level and up to four addresses, from a browser
  with a valid `vid` cookie and a browser user agent, under the page view's 120-an-hour cap
  per address. It names no visitor: it labels only its own cookie's person. Claimed
  addresses are looked up only behind a VPN or data centre, two a report; uncached ones at
  most 6 a day per sender (as below) and 100 a day in all. A report whose claims are looked up
  is answered a fixed 5 seconds later (`LABEL_WAIT_MS`), whatever the lookup took; the page
  script sends its next report only then, so reports stay in order.
- **Network lookups:** proxycheck.io, cached in Redis 30 days (`visitors:net2:<ip>`, an IPv6
  address by its /64) with the place and point it reports. Only public, well-formed addresses are
  sent. At most 600 a UTC day (a
  Redis counter), which leaves 400 of the free 1,000 a day for the whisper form, and at most
  20 of them for one sender (an IPv4 address, or an IPv6 /48). The key is
  `PROXYCHECK_API_KEY` ([ops.md](ops.md#secrets)).
- **Keys:** the PostHog personal key (query), the public PostHog project token (label
  writes), the proxycheck key, the Upstash pair, the session secret (owner mark). Logs carry
  an error name, an HTTP status or a short reason, never a key or an address.

### What the page script collects

`instrumentation-client.ts` with `lib/visitor-facts.ts` and `lib/visitor-backup.ts`. No
permission is ever asked for. A fact the browser does not give is left out, never guessed.
The person properties go out in one `$set` when any of them changed since this browser last
sent them; every probe is time-limited (500 ms each, WebRTC 2 s) and a failure only leaves
its fact out.

| Property                                                                                                                 | What                                                                                                                                                                                                          | Where it works                                                         |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `device_memory_gb`, `device_cores`, `device_touch_points`, `device_pixel_ratio`, `device_color_depth`                    | hardware                                                                                                                                                                                                      | memory: Chromium; the rest everywhere                                  |
| `device_gpu`                                                                                                             | graphics chip from WebGL                                                                                                                                                                                      | Chromium names the chip (`Apple M5`); Safari says `Apple GPU`          |
| `device_model`, `device_platform_version`, `device_arch`, `device_form`                                                  | client hints: phone model, real OS version                                                                                                                                                                    | Chromium                                                               |
| `languages`, `intl_locale`, `intl_zone`, `intl_calendar`, `intl_numbering`, `intl_hour_cycle`                            | languages, the clock zone and the clock and number format                                                                                                                                                     | everywhere                                                             |
| `connection`, `connection_downlink`, `connection_rtt`, `save_data`                                                       | network speed class, Mbit/s, round trip in ms, data saver                                                                                                                                                     | Chromium                                                               |
| `prefers_dark`, `prefers_reduced_motion`, `prefers_contrast`, `prefers_forced_colors`, `prefers_reduced_data`, `pointer` | display preferences and `fine`/`coarse` pointer; a feature the browser does not know is left out                                                                                                              | reduced data: Chromium behind a flag; the rest everywhere              |
| `kbd_layout`                                                                                                             | `qwerty`, `qwertz`, `azerty`, `dvorak`, `colemak`, else the characters of six keys (`йцняфь`)                                                                                                                 | Chromium                                                               |
| `storage_quota_mb`, `private_hint`                                                                                       | storage quota; a private window guessed when the browser refuses the private file system (Safari 17+, Firefox). Chrome's incognito reports the same quota as a normal window and is not told                  | everywhere                                                             |
| `media_cams`, `media_mics`, `media_speakers`                                                                             | devices of each kind; without permission browsers list at most one of each, so read "has one"                                                                                                                 | everywhere; WebKit listed no speakers                                  |
| `adblock`                                                                                                                | an element with ad class names is hidden or removed within one frame                                                                                                                                          | everywhere                                                             |
| `webdriver`, `pdf_viewer`                                                                                                | the browser is driven by automation; built-in PDF viewer                                                                                                                                                      | everywhere                                                             |
| `in_app`                                                                                                                 | the app whose built-in browser opened the link (Instagram, Facebook, LinkedIn, X, Snapchat, TikTok, Line, WeChat, Telegram, Google app, Android web view); also on every event of the session                 | everywhere, from the user agent                                        |
| `webrtc_ips`                                                                                                             | the public addresses two STUN servers (Google, Cloudflare) see; behind a VPN that lets WebRTC out directly, the real one. Also sent in the report to `/api/seen`, and a `visitor_network` event on every load | Chrome and WebKit (Safari's engine) both answered in the browser check |
| `fp_id`, `fp_confidence`, `fp_<component>`                                                                               | FingerprintJS fingerprint and its 40-odd parts (long values as short hashes)                                                                                                                                  | everywhere                                                             |
| `arrival_ref`, `arrival_utm`                                                                                             | first visit's referrer (`$direct` without one) and `utm_*` tags (`none`), set once                                                                                                                            | everywhere                                                             |

**The id's copies.** Besides the `vid` cookie, the script keeps the visitor id in
localStorage (`vid`), IndexedDB (database `v`, store `k`) and Cache Storage (cache `v`, a
made-up `/__v` entry that is never fetched). On each load, before PostHog starts (at most
300 ms later), the oldest copy that answered in time wins (by its UUIDv7 time); when it is
not the cookie's id, the cookie is set back to it and a `vid_restored` event carries the id
it replaced (`vid_replaced`), the one the server just recorded its page view under. A store
that did not answer in time is left alone. In WebKit's private sessions the Cache Storage
copy was gone after each page load (Playwright, 19 Dec 2026); the other two copies remained
and the restore worked.

### PostHog setup

```sh
node scripts/posthog-setup.mjs --project <id>          # prints what it would change
node scripts/posthog-setup.mjs --project <id> --apply  # does it
```

It reads `POSTHOG_PERSONAL_API_KEY`, is safe to run again, and never deletes. It makes:

- the `Filter Bot Events` transformation (PostHog's bot-detection template);
- the project's persons-on-events mode `person_id_override_properties_joined`, so PostHog's
  charts filter on a person's labels as they are now, not as they were when each event
  arrived. Set first: without it the filter below would hide every event stored before its
  visitor was labelled;
- one test-account filter, `visitor_kind` exactly `reader`, replacing the old
  `visitor_kind`/`visitor_mine` entries and keeping any other, so "filter out internal and
  test users" leaves the same readers the admin page counts;
- fifteen cohorts, one per group (loyalty, what they read, depth, network, how they found the
  site, and `Automated visitors`), which PostHog recalculates about once a day. The admin page
  never reads them;
- the `No page views in a day` alert (and its insight), emailed to the PostHog account owner,
  so a silent capture is noticed.

Every run, `--apply` included, first prints the project's current test-account filters and
modifiers as one JSON line: keep it to undo. To undo: PATCH the project back to that line; set the transformation's
and the alert's `enabled` to `false` in PostHog. Person properties and cohorts are additive
and can stay. Events the bot filter dropped are gone.

### Relabel and audit

```sh
node scripts/visitor-labels.mjs --project <id> --range 90d          # recount, print what differs
node scripts/visitor-labels.mjs --project <id> --range 90d --apply  # write the recounted labels
```

It recounts every visitor's kind from raw events with the recount rule above and prints, per
kind, the stored and the recounted count, the ids that differ (their last 8 characters), the
stamped ids holding `net_ip` but no `net_kind` (a network lookup that never answered; count
and up to 30 ids), and the readers, quick looks, automated and yours the page should show for
the range. With
`--apply` it writes the recounted `visitor_kind`, `scripted`, `your_wifi` and any missing
facts from the latest events, and removes the old labels. Safe to run again.
