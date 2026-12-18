# The admin host

One private back office for the owner at `admin.<your-domain>` (`site.config.mjs`
`adminUrl`): the Keystatic editor and an analytics dashboard, both behind the CMS
passkey ([auth.md](auth.md)).

## Map

| Host                  | Serves                                                                                                                   | Gate                |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------- |
| `<your-domain>`       | The public site. `/keystatic`, `/auth/keystatic` and `/dashboard` 308 to the admin host; their APIs 404.                 | none                |
| `admin.<your-domain>` | `/` (the dashboard home), `/dashboard/*`, `/keystatic`, the login at `/auth/keystatic`, their APIs. Everything else 404. | CMS passkey session |
| `diary.<your-domain>` | The diary ([diary.md](diary.md)). Untouched by this host.                                                                | diary passkey       |

`proxy.ts` routes the admin host (`adminProxy`); `lib/admin/host.ts` decides which requests
are on it. Only a production deployment has an admin host. Previews, local dev and tests serve
`/dashboard` and `/keystatic` by path on their own host, behind the same gate.

Every admin-host response carries `X-Robots-Tag: noindex, nofollow`, `Cache-Control:
no-store` and the proxy's CSP (with a nonce on gated pages); `robots.txt` disallows
everything. PostHog never loads there (`lib/analytics.ts`) and `/ingest` does not exist there.

## Decision

- **Requirements:** one owner, free tiers only, maintained by agents. The editor needed a home
  off the public origin, and analytics needed a private place beside it.
- **Chosen:** a subdomain of the site, reusing the CMS passkey and session. Passkeys keep the
  site's host as their relying party, which a subdomain may claim, so existing devices work
  without re-enrolling; the only accepted WebAuthn origin in production is the admin origin.
- **Rejected:** the diary on the admin host. It would share an origin with Keystatic's large
  third-party bundle while the diary is decrypted in the page. The diary keeps its own host.
- **Rejected:** Cloudflare Web Analytics. Fewer facts than PostHog, and a second tracker.
- **Analytics requirements:** one reader (the owner, not an engineer, mostly on a phone), a few
  thousand page views a quarter, free tiers, maintained by agents.
- **Chosen:** a card dashboard drawn by the site as server-rendered SVG from nine fixed HogQL
  queries per load (after the visitor census, [visitors.md](visitors.md)), with one small
  polled endpoint for live visitors.
- **Rejected:** PostHog's embedded dashboards. PostHog's look and words, and a share link that
  works without the passkey.
- **Rejected:** a chart library. A new dependency tree on the admin origin for about 400 lines
  of SVG, and charts the page tests could no longer read.

## Parts

| Part              | Owner code                                                    | Interface                                                 | When it fails                                                                         |
| ----------------- | ------------------------------------------------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Routing           | `proxy.ts`, `lib/admin/host.ts`, `next.config.mjs`            | Host + path                                               | No session secret: 503 on every gated path.                                           |
| Editor            | `app/keystatic/`, `keystatic.config.ts`                       | `/keystatic`, `/api/keystatic`                            | GitHub sign-in fails until the GitHub App lists the admin-host callback URL.          |
| Analytics queries | `lib/posthog/query.ts`, `lib/posthog/flow.ts`                 | `fetch*(env, range)`, PostHog query API, server-side only | PostHog down or slow (10 s): that card shows its error line; no key: "not connected". |
| Visitors          | `lib/visitors/`, `app/dashboard/analytics/visitors/`          | [visitors.md](visitors.md)                                | See there.                                                                            |
| Analytics screen  | `app/dashboard/analytics/`, `components/dashboard/analytics/` | `/dashboard/analytics?range=`                             | An unknown range is 7 days.                                                           |
| Live visitors     | `app/api/dashboard/analytics/live/route.ts`                   | `GET`, JSON, once a minute                                | 401, 502 or 503: the card keeps its last numbers and tries again.                     |
| World map         | `lib/geo/world.ts`, from `scripts/build-world-map.mjs`        | country code → SVG path                                   | Static data; an unknown code is not drawn.                                            |

## Data

- The back office stores nothing of its own. The editor commits to GitHub; analytics reads
  PostHog on each page load. PostHog is the source of truth; the key is a personal API key
  read through `lib/env.ts`. It carries write scopes as well as query read, so treat it as
  powerful. The site only sends it fixed `SELECT`s; visitor labels are saved with the public
  project token ([visitors.md](visitors.md)).
