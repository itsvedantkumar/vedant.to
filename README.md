# vedant.to

Vedant Kumar's personal site: a blog, daily notes and quotes, with its own editor, private diary and visitor analytics.

**[Read it at vedant.to](https://vedant.to)**

![The home page of vedant.to in its light and its dark theme: a short menu, the name Vedant and the three newest posts](docs/images/home.png)

Posts are files in [`content/`](content). The editor sits behind a passkey, each save is a commit, and the site rebuilds itself.

An **AI agent** writes the [private diary](docs/diary.md) through a private link: text, photos, audio and video, all encrypted. The owner opens it with a passkey.

**It leaves out** comments, reader accounts and a newsletter.

## Run it on your computer

You need Node 24. The blog needs no accounts.

```sh
git clone https://github.com/itsvedantkumar/vedant.to.git
cd vedant.to
npm ci
npm run dev
```

Open http://localhost:3000. The posts are the files in `content/` on your computer. The editor needs a passkey and a free database here too: [set it up](docs/developing.md#the-editor-on-your-computer).

## Make it yours

[Deploy your own copy](docs/deploy.md) goes from a fork to a live site. One file, [`site.config.mjs`](site.config.mjs), holds the name, domains and accounts.

## Documents

- [Developing](docs/developing.md): layout, tests, publishing
- [Editor and analytics](docs/admin.md), [visitors](docs/visitors.md) and [passkeys](docs/auth.md)
- [Backups, alerts and recovery](docs/ops.md)
- [Style guide](docs/style.md)
- [Guide for coding agents](.omp/AGENTS.md)
- [Contributing](.github/CONTRIBUTING.md) and [security](.github/SECURITY.md)

## Licence

[MIT](LICENSE) for the code. The writing in `content/` is not included.
