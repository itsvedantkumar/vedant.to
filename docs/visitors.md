# Visitors

The analytics page ([admin.md](admin.md)) counts real other people only. It knows which
visits are the owner's and which are automated, leaves both out, and shows what kinds of
people came. Nothing is typed or kept by hand.

## Map

| Screen           | Where                                             | Shows                                                                                                                                                                                                                                      |
| ---------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Left-out line    | under the range picker                            | `left out: N visitors that were you · M automated`, with `include mine`. Tapping it counts the owner's visits again and the line reads `including N … · left out: M automated`.                                                            |
| Four group cards | `/dashboard/analytics`                            | `how often they come`, `what they come for`, `how well they read`, `what network they’re on`, as people counts. A bar opens the visitors list for that group.                                                                              |
| Latest visitors  | `/dashboard/analytics`                            | The newest five, then `all N visitors →`.                                                                                                                                                                                                  |
| Visitors list    | `/dashboard/analytics/visitors?range=&me=&group=` | One row per visitor: its name, device · place, one tag, network, how they found the site, visits, pages, what they read, last seen. The first 200 rows.                                                                                    |
| One visitor      | `/dashboard/analytics/visitors/<id>`              | Its name, what is known (device, hardware, place and what each address database says, network, address, id, language and clock, first seen, visits) and each visit: pages, time, read depth, outbound clicks, copied text, recording link. |

Bots are filtered out of every number and never shown as a group. The owner's rows appear
only with `include mine`, tagged `you` or `probably you`.

## Decision

- **Requirements:** one reader (the owner, mostly on a phone), a few hundred visitors, free
  tiers only, kept running by agents. No manual address lists, no names, no personal links.
- **Chosen:** PostHog stays the only store of visitor data. The admin page judges every
  visitor each time it loads, with pure functions in `lib/visitors`, and writes its verdicts
  back to PostHog as person properties so PostHog's own screens agree. Redis holds only a
  30-day cache of network lookups, a daily lookup counter and the addresses the owner signed
  in from. No new service, database or scheduled job. Labels are derived, so a rule change
  relabels everyone on the next load.
- **Rejected:** PostHog cohorts as the source of the page's numbers. They recalculate once a
  day, so a bot would count for up to a day, and they cannot use the network lookup. The
  cohorts exist (see Data) for work inside PostHog.
- **Rejected:** a scheduled job that labels visitors (the ops worker). A second place holding
  the PostHog key and another unattended job, for a page one person opens; labels would still
  lag behind the visit.
- **Rejected:** our own table of visitors. A second copy of personal data to secure and back
  up.
- **Left out of PostHog on purpose:** surveys, `identify` with a name or email, group
  analytics, feature flags, PostHog's built-in dashboards and retention reports, a location
  prompt or any other permission prompt, cookieless mode and address anonymising.

## Rules

Every threshold lives in `lib/visitors/`. Each is tested.

- **You:** the visitor's PostHog person is flagged as an internal user. A browser gets the
  flag after the owner signs into admin on it (see Data); earlier visits of that browser are
  labelled too.
- **Probably you:** not "you", and one of its page views shares an address and calendar day
  with a "you" visitor, and that address is a home or office line, and the server itself has
  seen the owner on that address (see Owner addresses under Data). Mobile data, relays, VPNs
  and unknown networks never count: many strangers sit behind one such address. Anyone on a
  line the owner's devices used that day (family, an office, a café) counts as well. The
  browser's owner flag alone is not enough: anyone can set the cookie or forge the flag, and
  would otherwise hide everyone on their own line.
- **Network kind**, from a proxycheck answer, first match wins: a named VPN or relay
  operator → `vpn`; hosting → `data-centre`; VPN, proxy or Tor flagged → `vpn`; wireless →
  `mobile`; residential or business → `line`; else `unknown`. A private-relay visitor is a
  person behind a relay, so it counts. Names are lowercased, with legal words dropped
  (`limited`, `pvt`, `inc` …) and a few big carriers shortened; at most 60 characters.
- **Automated**, only for a visitor with no clicks. The first rule that matches wins:
  1. PostHog's own traffic verdict on the visitor's latest event is anything but `Regular` →
     `flagged by posthog`.
  2. Network kind is `data-centre` → `data centre`.
  3. One page view, under 30 seconds in all, network not `vpn`, and the browser's clock zone
     and the address's zone differ by 3 hours or more → `clock does not match address`.
  4. One page view, under 30 seconds, desktop Chrome whose major version is 8 or more behind
     the newest Chrome clicked on the site in the same month, the month before or the month
     after → `outdated browser`. Skipped when no click falls in those months. The newest
     Chrome is read from all clicks, whatever the range, so a visitor gets the same verdict
     on `today` as on `year`. A version higher than Chrome could have reached by then
     (Chrome 120 on 5 December 2023, a new major every four weeks, plus two for beta and dev
     builds) is forged and ignored, so one forged click cannot make every quick visitor look
     outdated.

  Everything else is a person. The rules will miss some bots and can hide a person who looked
  once for under 30 seconds through a wrong clock or an old Chrome; the left-out count is the
  check.

- **Loyalty**, by distinct days with events, all-time: 1 `first-time`, 2 `came-back`, 3 or
  more `regular`.
- **Reads:** the section (first path segment) with the most seconds read; with no timings,
  the alphabetically first viewed section; else `home`.
- **Depth:** `end` when a page other than `/` was read to 90% or more for 30 seconds or more;
  else `glance` under 15 seconds read in total; else `part`.
- **Range:** it picks who counts (anyone seen in it); the facts about each person are
  all-time. The period before the range is read too, because the headline cards compare
  with it.
- **Place** (`placeOf`): the page says only what the address really tells. proxycheck's
  place for the visitor's latest address comes first: on a home line where PostHog's GeoIP
  named a city 500 km off with a 20 km radius, proxycheck named the right one. A district
  in brackets is dropped (`Example City (Industrial Layout)` → `example city`). Without a
  proxycheck place, PostHog's GeoIP counts, its city only when its own accuracy radius
  (`$geoip_accuracy_radius`) is 50 km or less: on Indian mobile data that radius is 200 to
  500 km, and its city matched proxycheck's for none of the visitors checked. On mobile data
  the city is never shown, from either: both name the carrier's hub (every Jio address reads
  Navi Mumbai). An unknown city reads `<region>, city unknown`, with `, <cc>` when abroad;
  without a region, the country; else `somewhere`. The `where they are` card and its top
  cities use the same place, so a guessed city is never counted. A visitor's page also shows
  what each database says as it says it (`posthog says: …` with its radius, `proxycheck
says: …`), under the summary, with a note that an address points only to an area.
- **Device name** (`deviceWords`), as precise as the browser allows. An iPhone by its screen
  size, every model of that size named (`iphone 16 pro / 17 / 17 pro`): Safari never
  reports the model. A Mac that reports more than one touch point is an iPad (iPadOS Safari
  says it is a Mac). A Mac by its chip when the GPU string names it (`mac (m3 pro)`); Safari
  says only `Apple GPU`, and no browser tells an Air from a Pro. An Android device by the
  model its browser reports (`android phone (pixel 9)`). Everything else by system:
  `windows pc`, `linux pc`, `chromebook`, else phone, tablet or computer.
- **Name** (`visitorName`): a short name that stays the same on every load
  (`quiet-otter`), picked from two lists of 64 kind, neutral words by a hash (FNV-1a) of the
  PostHog id. 4,096 names, so two visitors can share one; the visitor's page also shows the
  id itself.

## Parts

| Part                                                                   | Owns                                             | Others reach it by                                           | When it fails or is slow                                                                                   |
| ---------------------------------------------------------------------- | ------------------------------------------------ | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| Site page script (`instrumentation-client.ts`, `lib/visitor-facts.ts`) | profiles, device facts, the owner mark           | PostHog's `/mx`                                              | Swallowed; the page is unaffected; facts go out on the next visit.                                         |
| Owner cookie (`lib/analytics.ts`)                                      | "this browser is the owner's"                    | set at admin sign-in, read by the page script                | The browser stays unmarked; its visits show as a visitor until the next sign-in.                           |
| PostHog                                                                | events, persons, labels: the source of truth     | `runHogQL` (`lib/posthog/query.ts`, 10 s limit), capture API | Each card shows `PostHog didn’t answer, try again in a minute.`; nothing is lost.                          |
| Census (`lib/visitors/census.ts`, `judge.ts`, `labels.ts`)             | who is a person, who is the owner, the groups    | `takeCensus` on page load                                    | The visitor cards show the error line; the other cards still leave out everyone labelled on earlier loads. |
| proxycheck (`lib/visitors/network.ts`)                                 | the network of an address                        | `lookupNetworks`, 4 s limit, cached 30 days                  | Network reads `unknown`; the data-centre rule is skipped for that visitor until a later load.              |
| Redis (`lib/redis.ts`)                                                 | lookup cache, daily counter, owner addresses     | `lib/redis.ts`                                               | No lookups and nobody `probably you` that load; sign-in and the pages work as before.                      |
| Label save (`lib/posthog/capture.ts`)                                  | PostHog's copy of the verdicts                   | `saveLabels` after the census                                | Logged; the page is right anyway; retried on the next load.                                                |
| `scripts/posthog-setup.mjs`                                            | bot filter, test-account filters, cohorts, alert | run by hand                                                  | Prints what failed; safe to run again.                                                                     |

PostHog applies a label save to its stored labels a few minutes later, so `saveLabels`
remembers in Redis for 7 days what it last sent each visitor and skips sending the same
change again in between; without Redis it sends every change, as each load did before.

Signed out, the pages redirect to sign-in and neither PostHog nor proxycheck is asked. A
malformed or unknown visitor id is the not-found page.

## Data

- **Events and persons** live in PostHog, kept a year on the free plan; there is no second
  copy. Every visitor now has a person profile, with device facts sent by the browser.
- **Person properties written by the admin page** (`lib/posthog/capture.ts`, only changed
  keys, newest visitors first, at most 500 a load): `visitor_kind` (`person` | `automated`),
  `visitor_why`, `visitor_mine` (`you` | `probably you` | empty), `visitor_loyalty`,
  `visitor_reads`, `visitor_depth`, `visitor_source`, and `net_name`, `net_kind`, `net_asn`,
  `net_org` where a network is known. The write uses the public project token, not the
  personal key. A forged event cannot make itself a person: the verdict is recomputed on
  every load.
- **Owner marker:** a cookie `own=1` on the site's domain, set when a passkey sign-in
  succeeds on the admin host. It is a marker, not a credential: it grants nothing, no server
  code reads it, and setting it yourself only hides your own browser's visits. The site script
  reads it and flags the person as internal. Signing out does not clear it.
- **Owner addresses** (`lib/visitors/owner.ts`): the address the platform saw
  (`x-vercel-forwarded-for`, never a header the client sets) when a passkey sign-in succeeds
  on the admin host, and on each signed-in load of the analytics page and the visitors list.
  Kept in Redis 400 days (`visitors:owner-ip:<ip>`), renewed each time; only public,
  well-formed addresses. "Probably you" starts only from these, because a browser's owner
  mark can be forged and a signed-in request cannot. The write waits at most 1 second
  (`@upstash/redis` has no timeout and retries): a slow Redis logs `analytics: owner
address not recorded (timeout)` and the sign-in or page goes on.
- **Network lookups:** proxycheck.io, cached in Redis 30 days (`visitors:net:<ip>`) with
  the place it reports (city, region, country; at most 60 characters each). Answers cached
  before places were kept stay valid and show no proxycheck place until they expire. Only
  public, well-formed addresses are sent. At most 200 lookups a load and 600 a UTC day (a
  Redis counter), which leaves 400 of the free 1,000 a day for the whisper form. Over the
  allowance or down, networks read `unknown`. The key is `PROXYCHECK_API_KEY`
  ([ops.md](ops.md#secrets)); keyless lookups work under the same caps.
- **Keys:** the PostHog personal key (query), the public PostHog project token (label
  writes), the proxycheck key, the Upstash pair. Logs carry an error name, an HTTP status or
  a short reason. A failed query is logged as its error's `name: message` (an HTTP status, a
  timeout or a failed connection), which never holds a key or an address.

### What the page script collects

`instrumentation-client.ts` with `lib/visitor-facts.ts` and `lib/visitor-backup.ts`. No
permission is ever asked for. A fact the browser does not give is left out, never guessed.
The person properties go out in one `$set` when any of them changed since this browser last
sent them; every probe is time-limited (500 ms each, WebRTC 2 s) and a failure only leaves
its fact out.

| Property                                                                                                                 | What                                                                                                                                                                                          | Where it works                                                         |
| ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `device_memory_gb`, `device_cores`, `device_touch_points`, `device_pixel_ratio`, `device_color_depth`                    | hardware                                                                                                                                                                                      | memory: Chromium; the rest everywhere                                  |
| `device_gpu`                                                                                                             | graphics chip from WebGL                                                                                                                                                                      | Chromium names the chip (`Apple M5`); Safari says `Apple GPU`          |
| `device_model`, `device_platform_version`, `device_arch`, `device_form`                                                  | client hints: phone model, real OS version                                                                                                                                                    | Chromium                                                               |
| `languages`, `intl_locale`, `intl_calendar`, `intl_numbering`, `intl_hour_cycle`                                         | languages and the clock and number format                                                                                                                                                     | everywhere                                                             |
| `connection`, `connection_downlink`, `connection_rtt`, `save_data`                                                       | network speed class, Mbit/s, round trip in ms, data saver                                                                                                                                     | Chromium                                                               |
| `prefers_dark`, `prefers_reduced_motion`, `prefers_contrast`, `prefers_forced_colors`, `prefers_reduced_data`, `pointer` | display preferences and `fine`/`coarse` pointer; a feature the browser does not know is left out                                                                                              | reduced data: Chromium behind a flag; the rest everywhere              |
| `kbd_layout`                                                                                                             | `qwerty`, `qwertz`, `azerty`, `dvorak`, `colemak`, else the characters of six keys (`йцняфь`)                                                                                                 | Chromium                                                               |
| `storage_quota_mb`, `private_hint`                                                                                       | storage quota; a private window guessed when the browser refuses the private file system (Safari 17+, Firefox). Chrome's incognito reports the same quota as a normal window and is not told  | everywhere                                                             |
| `media_cams`, `media_mics`, `media_speakers`                                                                             | devices of each kind; without permission browsers list at most one of each, so read "has one"                                                                                                 | everywhere; WebKit listed no speakers                                  |
| `adblock`                                                                                                                | an element with ad class names is hidden or removed within one frame                                                                                                                          | everywhere                                                             |
| `webdriver`, `pdf_viewer`                                                                                                | the browser is driven by automation; built-in PDF viewer                                                                                                                                      | everywhere                                                             |
| `in_app`                                                                                                                 | the app whose built-in browser opened the link (Instagram, Facebook, LinkedIn, X, Snapchat, TikTok, Line, WeChat, Telegram, Google app, Android web view); also on every event of the session | everywhere, from the user agent                                        |
| `webrtc_ips`                                                                                                             | the public addresses two STUN servers (Google, Cloudflare) see; behind a VPN that lets WebRTC out directly, the real one. Also a `visitor_network` event on every load                        | Chrome and WebKit (Safari's engine) both answered in the browser check |
| `fp_id`, `fp_confidence`, `fp_<component>`                                                                               | FingerprintJS fingerprint and its 40-odd parts (long values as short hashes)                                                                                                                  | everywhere                                                             |
| `arrival_ref`, `arrival_utm`                                                                                             | first visit's referrer (`$direct` without one) and `utm_*` tags (`none`), set once                                                                                                            | everywhere                                                             |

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
- two test-account filters, so PostHog's own screens leave out `automated` and
  `you`/`probably you` visitors;
- fifteen cohorts, one per group (loyalty, what they read, depth, network, how they found the
  site, and `Automated visitors`), which PostHog recalculates about once a day. The admin page
  never reads them;
- the `No page views in a day` alert (and its insight), emailed to the PostHog account owner,
  so a silent capture is noticed.

To undo: set the transformation's and the alert's `enabled` to `false` in PostHog. Person
properties and cohorts are additive and can stay. Events the bot filter dropped are gone.
