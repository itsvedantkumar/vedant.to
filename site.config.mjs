// The one file to edit when you fork this site. Everything that names the
// owner, the domain, or an account derives from here: lib/constants.ts for
// TypeScript, next.config.mjs and scripts/*.mjs directly. `npm run check`
// fails if any of these values is hardcoded anywhere else
// (scripts/check-identity.mjs).
//
// Plain ESM on purpose: next.config.mjs and the Node scripts cannot import a
// TypeScript module.

export const site = {
  /** Short name shown in the title bar, nav, feeds and PWA. */
  name: 'Vedant',
  /** Full name for author fields, JSON-LD and the licence. */
  author: 'Vedant Kumar',
  /**
   * One line under the name on the homepage and in <meta name="description">. On the
   * homepage the word `movies` links to Letterboxd and `music` to Spotify.
   */
  description: 'I love watching movies, listening to music, and absorbing culture.',
  /** Canonical origin, no trailing slash. Also the WebAuthn relying-party id host. */
  url: 'https://vedant.to',
  /** Public host for uploaded images (Cloudflare R2 behind a custom domain). */
  assetsUrl: 'https://assets.vedant.to',
  /**
   * Private diary (docs/diary.md). Must be a subdomain of `url`: it shares the
   * passkey relying party. Its first label must stay `diary`, which proxy.ts's
   * matcher spells literally.
   */
  diaryUrl: 'https://diary.vedant.to',
  /**
   * The owner's back office (docs/admin.md): the editor and analytics, behind
   * the CMS passkey. A subdomain of `url`, so existing CMS passkeys (relying
   * party `url`'s host) keep working there. Its first label must stay `admin`,
   * which proxy.ts's matcher spells literally.
   */
  adminUrl: 'https://admin.vedant.to',
  /**
   * Copy the diary's files to a second store every night (docs/diary.md). The
   * ops Worker then treats a missing or failing copy as a backup failure and
   * mails. A fork without the `DIARY_MIRROR_*` variables sets this false.
   */
  diaryMirror: true,
  /**
   * Frozen archive of the previous (Framer-built) site, served by its own
   * Cloudflare Worker. Mirrored Framer assets live under `<legacyUrl>/fr-mirr/`,
   * and that prefix must be exactly as long as `https://framerusercontent.com/`
   * (30 bytes) because the archive's binary CMS blobs address themselves by
   * absolute byte offset. scripts/legacy-mirror.mjs asserts this.
   */
  legacyUrl: 'https://old.vedant.to',
  /** Keystatic writes to this repo in production. */
  github: { owner: 'itsvedantkumar', repo: 'vedant.to' },
  /** Handles only, no URLs. Leave a handle empty to drop the link. */
  social: {
    x: 'itsvedantkumar',
    github: 'itsvedantkumar',
    linkedin: 'itsvedantkumar',
    letterboxd: 'itsvedantkumar',
    spotify: 'gh4xje04nt4gjokd86fklfwuw',
    instagram: 'its.vedant.kumar',
    youtube: 'itsvedantkumar',
  },
  /** Press and profile pages linked from the site. Full URLs. */
  links: {
    iafIndia: 'https://www.iafindia.com/mr-vedant-kumar/',
  },
  email: {
    /** Public contact in the JSON-LD Person schema. */
    contact: 'vedant@simulacrum.world',
    /** Where /.well-known/security.txt and .github/SECURITY.md send vulnerability reports. */
    securityContact: 'vk.work.official@gmail.com',
    /** From-address for security alerts (must be a verified Resend sender). */
    security: 'security@vedant.to',
    /** From-address for /whisper mail. */
    whisper: 'whisper@vedant.to',
  },
};

export const siteHost = new URL(site.url).host;
export const assetsHost = new URL(site.assetsUrl).host;
export const legacyHost = new URL(site.legacyUrl).host;
export const diaryHost = new URL(site.diaryUrl).host;
export const adminHost = new URL(site.adminUrl).host;
