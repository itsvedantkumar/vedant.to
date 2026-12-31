# Contributing

This is the code of a personal site. Bug reports and fixes are welcome. The writing, the look and what the site is about are the owner's; to build something different, [make your own copy](../docs/deploy.md).

- **A bug:** open an issue with the page's address, what happened and your browser.
- **A security problem:** never in an issue. See [SECURITY.md](SECURITY.md).

## Before you send a change

You need Node 24.

```sh
npm ci
npm run verify
```

`npm run verify` runs the type check, the content audit, lint, the unit tests and the format check. A fix comes with a test that fails without it. The browser tests are in [Developing](../docs/developing.md).
