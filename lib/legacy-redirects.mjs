// Redirects that depend on which posts and daily entries exist. The CMS can
// create, rename or delete any entry, so every rule here is derived from the
// live slugs and can never point at a missing page or hide a live one.
//
// Plain ESM so next.config.mjs can import it.

/** Old slug -> the slug its entry lives under now, per section. */
export const LEGACY_RENAMES = {
  // Framer slug -> the slug its post was migrated under.
  blog: {
    'indian-food-chai-soft-power': 'indian-food-chai-and-soft-power',
    'religion-socially-accepted-cult-with-prolonged-brainwashing-imposition':
      'religion-socially-accepted-cult-with-prolonged-brainwashing-and-imposition',
  },
  daily: { '7th-august-2026': '7-august-2026' },
};

// path-to-regexp syntax, which a `source` must carry as literal text.
const literal = (path) => path.replace(/[()*+?:{}\\]/g, '\\$&');
// encodeURIComponent keeps ( ), which a destination would compile as a group.
const encodeSegment = (s) =>
  encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );

/**
 * The renames of one section whose target is live and whose source is not.
 * @param {Record<string, string>} pairs
 * @param {Set<string>} live
 */
const liveRenames = (pairs, live) =>
  Object.entries(pairs).filter(([from, to]) => live.has(to) && !live.has(from));

/** @param {string} section @param {[string, string][]} pairs */
const renameRedirects = (section, pairs) =>
  pairs.map(([from, to]) => ({
    source: `/${section}/${from}`,
    destination: `/${section}/${to}`,
    permanent: true,
  }));

/**
 * Redirects for old URLs of posts and daily entries. Old Framer blog URLs: a
 * post migrated under its old slug serves itself; a renamed one 308s to its
 * new slug; every other one 307s to the archive, so the next build that finds
 * it migrated drops the redirect.
 * @param {{ posts: Set<string>, daily: Set<string>, legacyPosts: string[], legacyUrl: string }} slugs
 *   `posts` and `daily` are the live slugs, `legacyPosts` the archived blog's.
 */
export function contentRedirects({ posts, daily, legacyPosts, legacyUrl }) {
  const blogRenames = liveRenames(LEGACY_RENAMES.blog, posts);
  const renamed = new Set(blogRenames.map(([from]) => from));
  const archived = legacyPosts.filter((s) => !posts.has(s) && !renamed.has(s));
  return [
    ...renameRedirects('daily', liveRenames(LEGACY_RENAMES.daily, daily)),
    ...renameRedirects('blog', blogRenames),
    // Browsers send a non-ASCII slug percent-encoded; the decoded form covers
    // a router that matches after decoding. ASCII slugs have one form.
    ...archived.flatMap((s) =>
      [...new Set([encodeURIComponent(s), s])].map((form) => ({
        source: `/blog/${literal(form)}`,
        destination: `${legacyUrl}/blog/${encodeSegment(s)}`,
        permanent: false,
      }))
    ),
    { source: '/poetry', destination: `${legacyUrl}/poetry`, permanent: false },
    {
      source: '/poetry/:slug',
      destination: `${legacyUrl}/poetry/:slug`,
      permanent: false,
    },
  ];
}
