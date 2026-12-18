# The admin host

One private back office for the owner at `admin.<your-domain>` (`site.config.mjs`
`adminUrl`): the Keystatic editor, a private writings notebook and a plain-words analytics
page, all behind the CMS passkey ([auth.md](auth.md)).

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
  off the public origin, and the new tools (writings, analytics) needed one place.
- **Chosen:** a subdomain of the site, reusing the CMS passkey and session. Passkeys keep the
  site's host as their relying party, which a subdomain may claim, so existing devices work
  without re-enrolling; the only accepted WebAuthn origin in production is the admin origin.
- **Rejected:** the diary on the admin host. It would share an origin with Keystatic's large
  third-party bundle while the diary is decrypted in the page. The diary keeps its own host.
- **Rejected:** Cloudflare Web Analytics. Fewer facts than PostHog, and a second tracker.

## Parts

| Part      | Owner code                                         | Interface                           | When it fails                                                                   |
| --------- | -------------------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------- |
| Routing   | `proxy.ts`, `lib/admin/host.ts`, `next.config.mjs` | Host + path                         | No session secret: 503 on every gated path.                                     |
| Editor    | `app/keystatic/`, `keystatic.config.ts`            | `/keystatic`, `/api/keystatic`      | GitHub sign-in fails until the GitHub App lists the admin-host callback URL.    |
| Writings  | `app/dashboard/writings/`, `lib/writings/store.ts` | `/api/dashboard/writings[/<id>]`    | Redis down: 503, notes intact. `WRITINGS_KEY` lost: notes unreadable.           |
| Analytics | `app/dashboard/analytics/`, `lib/posthog/query.ts` | PostHog query API, server-side only | PostHog down: an error line per section, no data lost. No key: "not connected". |

## Data

- Writings' source of truth is Upstash Redis, sealed with AES-256-GCM under `WRITINGS_KEY`.
  The key lives in the secrets catalog and on Vercel; without it the notes cannot be opened.
- Writings are not in the nightly backup yet.
- Analytics stores nothing; it reads PostHog on each page load.
