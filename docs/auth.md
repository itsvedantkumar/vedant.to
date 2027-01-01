# Keystatic authentication

`/keystatic` is effectively git write access to the content repo. It is gated by WebAuthn
passkeys (Touch ID, Face ID, or a hardware key) and nothing else. There is no password and
no HTTP Basic auth.

Exactly two credentials exist:

1. **A passkey session cookie** (`ks_session`). Minted only by a verified passkey assertion.
   It opens the CMS and lets you manage devices.
2. **The `x-enroll-token` header**, accepted only while `KEYSTATIC_ENROLL_TOKEN` is set on
   Vercel. It enrolls and removes passkeys. It never opens the CMS and never mints a session.

## Where it lives

In production the CMS, its login and the dashboard live on the admin host,
`admin.<your-domain>` (`site.config.mjs` `adminUrl`, [admin.md](admin.md)). On the site host
`/keystatic*`, `/auth/keystatic*` and `/dashboard*` answer 308 to the same path on the admin
host, and `/api/keystatic*`, `/api/auth/*` and `/api/dashboard/*` answer 404. Passkeys keep
the site's host as their rpID, which the admin subdomain may claim, so devices enrolled before
the move still work; the only accepted WebAuthn origin in production is the admin origin, and
`checkOrigin` accepts exactly the admin origin there (the site origin is refused, so a page on
the public site cannot sign the owner out). Previews accept the site origin and their own
`*.vercel.app` origin; local dev accepts the site origin and localhost. Previews and local dev
have no admin host: everything below is served by path on their own host.

## Request flow

`proxy.ts` gates everything under `/keystatic`, `/dashboard`, `/api/keystatic` and
`/api/dashboard`, plus `/` on the admin host (which is the dashboard home), and nothing else:

1. **Missing `KEYSTATIC_SESSION_SECRET`** → 503 for everyone.
2. **Valid passkey session** → allowed through, with a per-request CSP nonce.
3. **Otherwise** → a page load (GET or HEAD with `Sec-Fetch-Mode: navigate` or an HTML
   `Accept`) gets 307 to `/auth/keystatic?next=<path>`; anything else gets 401 JSON. Both carry
   `Cache-Control: no-store`. After login, `safeNext` returns only to `/dashboard*`,
   `/keystatic*` or the diary setup page, and falls back to `/dashboard`.

The proxy makes no network call. A request without a session carries no credential the proxy
accepts, so there is nothing to rate limit. `app/api/keystatic/[...params]/route.ts` checks
again (`requireAdmin`, session only), so a proxy bypass still meets the same rule.

## The `/api/auth/*` routes

`requireAdmin` in `lib/auth/guard.ts` accepts one credential per request:

- If an `x-enroll-token` header is sent, it is checked **instead of** the cookie. The attempt
  is metered before it is answered: 5 per 15 min per address (an IPv6 /64 counts as one), then
  50 per 15 min globally. A denied budget refuses even the correct token, with one exception:
  the correct token is not subject to the global budget when it has 32 characters or more, so
  attempts by others cannot block recovery. The compare is constant-time. In production a missing
  limiter store, an Upstash error or an Upstash timeout all refuse (`limitStrict` turns
  Upstash's `reason: 'timeout'` pass into a failure). It is metered whether or not a token is
  configured, so the answer does not reveal whether recovery is open.
- Otherwise the session cookie decides. A cookie is never metered.

Policy (`lib/auth/enrollment.ts` and the credentials route):

| Action                     | Passkey session | Enroll token |
| -------------------------- | --------------- | ------------ |
| Open the CMS               | yes             | no           |
| Enroll, ≥ 1 passkey exists | just signed in  | yes          |
| Enroll the first passkey   | no              | yes          |
| Remove a passkey           | just signed in  | yes          |
| Remove the last passkey    | no              | yes          |

**Just signed in** means a passkey sign-in at most 5 minutes ago (`signInAgainReason` in
`lib/auth/enrollment.ts`, checked by both register routes and the removal). A passkey outlives
every session, so an older session, a copied cookie or a browser left open cannot add one or
remove one: the answer is 401 and the device page links to a new sign-in that comes back to it.
The enroll token never needs a sign-in, so recovery does not depend on one.

The last-passkey rule is enforced inside one atomic Redis script (`removeCredential` in
`lib/webauthn/store.ts`), so two concurrent deletes cannot empty the set between them.
`/register/options` and `/register/verify` both re-check the enrollment rule; the second
request's verdict does not rely on the first. The save checks it once more in its own atomic
script (`saveCredential`): a session's passkey is stored only while that session's epoch is
still current and another passkey exists, so a sign-out or removal during an enrollment wins.
The enroll token skips both conditions.

Enrollment, sign-in and removal share one limit on a credential id (`credentialId` in
`lib/validation.ts`, WebAuthn's own 1023 bytes), so every stored passkey can be removed.

`/api/auth/status` reports whether passkeys are available, how many are enrolled, whether a
session is active and whether that session may enroll right now. It never says whether a token is set.

## Key files

| File                                   | Role                                                                       |
| -------------------------------------- | -------------------------------------------------------------------------- |
| `proxy.ts`                             | The gate.                                                                  |
| `lib/auth/session.ts`                  | Stateless HMAC-SHA256 `ks_session` cookie. Rejects any method but passkey. |
| `lib/auth/guard.ts`                    | `requireAdmin`, `checkOrigin`, `checkContentType`, token metering.         |
| `lib/auth/enrollment.ts`               | `enrollmentBlockedReason`, `signInAgainReason`.                            |
| `lib/auth/keystatic-github.ts`         | Binds the editor's GitHub sign-in to the browser; ends it at sign-out.     |
| `lib/auth/next-param.ts`               | `safeNext` open-redirect guard for `?next=`.                               |
| `lib/auth/notify.ts`                   | Best-effort email alerts on credential changes.                            |
| `lib/ratelimit.ts`                     | `makeRatelimit`, `limitStrict` for a secret's bucket, `takeDailySlot`.     |
| `lib/webauthn/config.ts`               | rpID / origin pinning per environment.                                     |
| `lib/webauthn/store.ts`                | Redis credential + challenge storage. Owns every `ks:*` key.               |
| `app/api/auth/**`                      | Route handlers, all `runtime = 'nodejs'`.                                  |
| `app/auth/keystatic/{page,layout}.tsx` | Login UI.                                                                  |
| `app/auth/keystatic/enroll/page.tsx`   | Device management; shows a token field when the session cannot enroll.     |

`lib/auth/session.ts` uses only Web Crypto and `atob`/`btoa`. `proxy.ts` runs on the Node.js
runtime as of Next 16, so this is a choice rather than a constraint: it keeps Redis and
`@simplewebauthn` off the path of every `/keystatic` request. `verifySession` returns `null`
on any problem and never throws, so a malformed cookie is declined instead of 500ing the gate.

## Design decisions

**Stateless session cookie, revoked by epoch.** The cookie is signed, not stored, and lives 12
hours. Each one carries the session epoch it was minted under (`ks:session:epoch` in Redis,
absent = 0; cookies from before epochs count as 0). Logout, a successful passkey removal and a
passkey suspension bump the epoch (the last two in the same atomic step), which revokes every
session at once, a copied cookie included. A login reads the epoch before it checks the passkey,
and its last write goes through only while the passkey is still enrolled, so a removal during a
login wins. The diary's setup code carries the epoch too and ends with the session that made it. `requireAdmin`, and so `/api/keystatic` and every passkey route, refuses
a cookie from any other epoch; in production an unreadable epoch (no Redis, error, 2 s timeout)
answers 503, while local dev without Upstash skips the check. Logout revokes only for a current
session, so nobody without the session can log the owner out. When the revocation fails it
answers 503 and leaves the session cookie, so signing out again can finish the job; both
sign-out buttons show the failure. `proxy.ts` stays Redis-free, so
the Keystatic page checks the session itself on load: a revoked cookie gets the login page, and
every `/api/keystatic` call, the GitHub token refresh included, is refused. Not covered: an
editor already open changes screens without a server request, so it keeps working until a
reload. Sign-out and a passkey removal also expire the GitHub cookies Keystatic keeps
(`keystatic-gh-access-token`, `keystatic-gh-refresh-token`) in the browser that asked. The token
itself is not revoked at GitHub: a copy held elsewhere lives until GitHub expires it, or until
the app's authorization is revoked in the GitHub account's settings.

**The editor's GitHub sign-in ends only where it started.** Keystatic takes an OAuth callback
without a `state`, so `lib/auth/keystatic-github.ts` adds one to every sign-in that lacks it,
in the same HttpOnly `ks-<state>` cookie Keystatic uses for the others. A callback with a code
but without its cookie never uses the code and goes to `/keystatic`, where a signed-out editor
starts a new sign-in. The return from installing the GitHub App (`state=close`) only closes its
tab: the editor keeps the sign-in it has.

**`SameSite=Lax`, not `Strict`.** Keystatic's GitHub OAuth callback arrives as a top-level
cross-site GET. `Strict` would drop the cookie and 401 the handoff.

**The token never becomes a session.** A token caller enrolls a device; that device is what
logs in. So setting the token grants enrollment for as long as it is set, and nothing that
outlives removing it except the passkeys it enrolled, each of which sends an alert.

**`checkContentType` compares the MIME essence.** `text/plain; charset=application/json` is
still the CORS-safelisted `text/plain` and sends no preflight, so it is refused.

**Every credential change emails an alert** (`lib/auth/notify.ts`, via Resend): passkey
enrolled, passkey removed. Sent with `after()`, so mail never delays the response. Goes to
`KEYSTATIC_ALERT_EMAIL`, falling back to `WHISPER_TO_EMAIL`.

**`checkOrigin` rejects `*.vercel.app` in production**, accepting it only when
`VERCEL_ENV === 'preview'`. Accepting the shared domain in prod would have admitted any
attacker-hosted page on it.

**The login page lives at `/auth/keystatic`, outside the `/keystatic` prefix.** Naming it
`/keystatic/login` would put it behind the gate it serves and loop.

## Verifying the gate is live

`.next/server/middleware-manifest.json` is **empty** after a build, because proxy compiles to
the Node server rather than the edge server. Look in
`.next/server/functions-config-manifest.json`, under `/_middleware`, which carries
`runtime: nodejs` and its matchers.

Better, check the running site:

```
curl -sI https://admin.<your-domain>/keystatic           # 401, cache-control: no-store
curl -sI -H 'Accept: text/html' https://admin.<your-domain>/
                                                          # 307 -> /auth/keystatic?next=%2Fdashboard
curl -s https://admin.<your-domain>/api/keystatic/x      # 401 {"error":"unauthorized"}
curl -sI https://<your-domain>/keystatic                 # 308 -> https://admin.<your-domain>/keystatic
```

A 200 from any of the admin-host requests means the gate is not doing its job. No response
carries `WWW-Authenticate`.

The diary ([docs/diary.md](diary.md)) has its own passkeys (registered for the diary host,
never these) and its own session:

```
curl -sI https://diary.vedant.to/                       # 200, x-robots-tag: noindex, cache-control: no-store
curl -s https://diary.vedant.to/api/diary/entries       # 401 {"error":"locked"}
curl -s -o /dev/null -w '%{http_code}' https://vedant.to/diary   # 404
```

## Storing the public key, a landmine

In `lib/webauthn/store.ts`:

```ts
/**
 * base64url of the COSE public key. MUST be a string: Upstash serialises to
 * JSON, and a raw Uint8Array round-trips as {"0":4,"1":167,…} — silently
 * corrupting the key and failing every subsequent assertion.
 */
```

This fails silently and late. Enrollment succeeds, and only the next authentication attempt
breaks. Anything binary going into Upstash needs the same treatment.

Challenges are burned atomically with `GETDEL` (`burnChallenge`), so a challenge cannot be
replayed even under concurrent requests.

## Environment variables

| Var                        | Required | Notes                                                                                               |
| -------------------------- | -------- | --------------------------------------------------------------------------------------------------- |
| `KEYSTATIC_SESSION_SECRET` | yes      | `openssl rand -hex 32`. Missing means 503 on all `/keystatic`. Rotating it kills every session.     |
| `KEYSTATIC_ENROLL_TOKEN`   | no       | `openssl rand -hex 32` (32+ characters). Set only for first enrollment or recovery, then remove it. |
| `KEYSTATIC_RP_ID`          | no       | Overrides the pinned `vedant.to`.                                                                   |
| `KEYSTATIC_ALERT_EMAIL`    | no       | Where credential alerts go. Falls back to `WHISPER_TO_EMAIL`. Needs `RESEND_API_KEY`.               |
| `UPSTASH_REDIS_REST_URL`   | yes      | Credentials, challenges, the session epoch and the token limiter. WebAuthn routes 503 without it.   |
| `UPSTASH_REDIS_REST_TOKEN` | yes      | As above.                                                                                           |

## Enrolling a device

With a passkey: unlock at `/auth/keystatic` on the admin host, go to `/auth/keystatic/enroll`
and add the device within 5 minutes; after that the page asks for another sign-in first.

## Recovery runbook (first device, or every device lost)

1. Set `KEYSTATIC_ENROLL_TOKEN` on Vercel for Production (`openssl rand -hex 32`).
2. Redeploy, so the running deployment reads it.
3. Open `/auth/keystatic/enroll`, paste the token into the token field, name the device and
   add it. Repeat for a second device. To remove a lost device's passkey, unlock with the new
   one and remove it there; removing the very last passkey needs the token
   (`DELETE /api/auth/webauthn/credentials?id=…` with the `x-enroll-token` header).
4. Remove `KEYSTATIC_ENROLL_TOKEN` from Vercel.
5. Redeploy again. Until this deploy is live, the token still works.

Logging out revokes every session. If a leaked cookie must die without logging in, rotate
`KEYSTATIC_SESSION_SECRET` and redeploy.

## Known limitations

- **Clone detection is weak.** The `suspended` flag on signature-counter regression only ever
  fires for hardware keys. iCloud Keychain and Google Password Manager passkeys always report
  `signCount: 0`. Treat it as a signal, not a control.
- **Preview deploys are a separate credential namespace.** Passkeys enrolled on a
  `*.vercel.app` preview have that rpID and will not work on the admin host, and the reverse.
  A preview needs its own enrollment with the token.
- **Origin comparison is a literal string match.** Production accepts the admin origin only;
  any other host that must sign in has to be added to the `origins` array in
  `lib/webauthn/config.ts`.
- **Keep at least two passkeys enrolled.** With one, losing that device means the recovery
  runbook above.
