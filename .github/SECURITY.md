# Security Policy

## Reporting a vulnerability

Found a security issue in [vedant.to](https://vedant.to)? Please report it
privately rather than opening a public issue.

- **Email:** vk.work.official@gmail.com
- Or open a [private security advisory](https://github.com/itsvedantkumar/vedant.to/security/advisories/new).

Please include steps to reproduce and the affected URL or component. You'll get
an acknowledgement within 72 hours.

## Supported versions

This is a continuously deployed site. Only the current `main` (live production)
is supported. Releases mark a point in time; fixes go to
`main` only.

## Hardening in place

- **HTTP security headers** on all public routes: CSP, HSTS (2y, preload),
  `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy`,
  `frame-ancestors 'none'`.
- **Admin gate:** `/keystatic` CMS UI is behind WebAuthn passkeys only. Recovery
  is a temporary, metered `KEYSTATIC_ENROLL_TOKEN` set on Vercel. Sessions are
  signed, 12h, and revoked en masse by rotating the signing secret. See
  [docs/auth.md](../docs/auth.md).
- **Rate limiting** (Upstash Redis, fail-closed in production) on every abusable
  endpoint: enroll-token checks, passkey enrollment, `/api/whisper`, and `/api/redact`
  (5 attempts per IP per hour, 60 site-wide, spent atomically before key derivation).
  OG cards are static files built at deploy time; there is no runtime image endpoint.
- **Redacted lines** are public only as ciphertext, sealed to a public key in this repo. The
  private key lives in Vercel env, encrypted under the reader's password with scrypt. See
  [docs/ops.md](../docs/ops.md#redacted-lines).
- **Whisper anti-abuse:** submissions need an HMAC proof-of-page-load token
  (30min TTL, 3s minimum age, burned on use), are capped at 3 per IP per 24h and
  50 per day site-wide, and are screened for proxy/VPN origin via proxycheck.io.
- **Secrets** live only in Vercel env (Production only), plus two Cloudflare
  Worker secrets (`RESEND_API_KEY`, and `GITHUB_WEBHOOK_SECRET`, which signs the
  deploy webhook); never committed. `NEXT_PUBLIC_*` values are public by design.
- **Dependency scanning:** Dependabot alerts and security update PRs;
  `osv-scanner` on the lockfile before each push when installed.
- **Secret scanning:** GitHub secret scanning with push protection; `gitleaks`
  over the pushed commits before each push when installed.
