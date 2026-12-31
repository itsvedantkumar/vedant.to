// Derived from site.config.mjs, the one file a fork edits. Keep this module
// free of literals: `npm run check` (scripts/check-identity.mjs) fails the
// build if the owner's name, domain or handles appear anywhere else.
import { adminHost, diaryHost, site, siteHost } from '@/site.config.mjs';

export const SITE_URL = site.url;
export const SITE_HOST = siteHost;
export const ASSETS_URL = site.assetsUrl;
export const LEGACY_URL = site.legacyUrl;
export const DIARY_URL = site.diaryUrl;
export const DIARY_HOST = diaryHost;
export const ADMIN_URL = site.adminUrl;
export const ADMIN_HOST = adminHost;
export const SITE_NAME = site.name;
export const AUTHOR = site.author;
export const SITE_DESCRIPTION = site.description;
export const TWITTER_HANDLE = site.social.x ? `@${site.social.x}` : '';
export const CONTACT_EMAIL = site.email.contact;
export const SECURITY_EMAIL = site.email.security;
export const SECURITY_CONTACT_EMAIL = site.email.securityContact;
export const WHISPER_EMAIL = site.email.whisper;

export const IAF_PROFILE_URL = site.links.iafIndia;

export const SOCIAL_LINKS = {
  x: site.social.x ? `https://x.com/${site.social.x}` : null,
  github: site.social.github ? `https://github.com/${site.social.github}` : null,
  linkedin: site.social.linkedin
    ? `https://www.linkedin.com/in/${site.social.linkedin}`
    : null,
  letterboxd: site.social.letterboxd
    ? `https://letterboxd.com/${site.social.letterboxd}/`
    : null,
  spotify: site.social.spotify
    ? `https://open.spotify.com/user/${site.social.spotify}`
    : null,
  instagram: site.social.instagram
    ? `https://www.instagram.com/${site.social.instagram}`
    : null,
  youtube: site.social.youtube
    ? `https://www.youtube.com/@${site.social.youtube}/videos`
    : null,
} as const;

// Twin of scripts/regex.mjs, which .mjs config and scripts use: they cannot import TS.
/** Escapes a literal for use inside a RegExp source. */
export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Matches exactly the canonical origin (no subdomains, no trailing path). */
export const SITE_ORIGIN_RE = new RegExp(`^${escapeRegExp(SITE_URL)}$`);
