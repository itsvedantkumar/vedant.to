# Security scanning

What runs where. The repo is public, so treat every gap here as internet-visible.

## Gates

| Tool              | Where                                                           | Command                                                                              |
| ----------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| eslint (security) | pre-push (`verify:quick`) and Vercel build (`verify`)           | `npm run lint`                                                                       |
| gitleaks          | pre-push, over the pushed commits (`$base..HEAD`), if installed | by hand, the full history: `gitleaks git --config .gitleaks.toml --log-opts="--all"` |
| osv-scanner       | pre-push, if installed                                          | `osv-scanner scan --lockfile package-lock.json`                                      |
| Secret scanning   | GitHub, with push protection                                    | repository settings                                                                  |
| Dependabot        | GitHub alerts and security update PRs                           | `.github/dependabot.yml`                                                             |
| npm audit         | manual                                                          | `npm audit --omit=dev --audit-level=high`                                            |
| semgrep           | manual                                                          | `semgrep scan --config auto`                                                         |
| nuclei            | manual, after a deploy                                          | `nuclei -u <url> -severity medium,high,critical -silent`                             |
| ZAP baseline      | manual, after a deploy                                          | `docker run --rm -t zaproxy/zap-stable zap-baseline.py -t <url>`                     |

`.githooks/pre-push` runs `npm run verify:quick` first, then each scanner that is installed; a
missing scanner is skipped with a message, not a failure. Install them with
`brew install gitleaks osv-scanner`. There is no CI besides the Vercel build, so nothing
else runs these on a schedule.

Dependabot checks npm monthly with a 7-day cooldown on new releases, groups every security
fix into one PR, and ignores majors of `@types/node`, `eslint` and `typescript` (pinned by
`engines` and by `eslint-config-next`'s peers).

## Request limits

- Every per-IP budget counts an address by its holder, an IPv6 /64 as one (`addressHolder` in
  `lib/visitors/network.ts`); a new limiter keys on it too.
- JSON bodies are read through `parseJson` (`lib/validation.ts`), which stops at 200,000 bytes
  unless the route sets its own `maxBytes`, or through `readCapped` (`lib/request.ts`). Never
  `req.json()` or `req.text()` on a public route.
- Mail shares one quota of 100 a day with the passkey alerts, so each public sender takes a slot
  of a daily allowance first (`takeDailySlot` in `lib/ratelimit.ts`): 50 whispers, 20
  redacted-line notices.

## Allowlists

- `.gitleaks.toml` extends the default rules and allows one line shape in
  `site.config.mjs` (the LinkedIn handle) for the `linkedin-client-id` rule only. Needs
  gitleaks 8.25 or newer.
- `eslint.config.mjs`: `security/detect-object-injection` is off. It flags every
  bracket-notation property access regardless of where the key comes from, which drowns out
  real findings on this codebase. `security/detect-non-literal-fs-filename` is a warning.
