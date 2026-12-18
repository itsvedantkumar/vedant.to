// schema.org JSON-LD, built automatically from existing data — no per-post
// hand-mapping. Drop each into a <script type="application/ld+json"> tag.

import { ogImageUrl } from '@/lib/metadata';
import {
  SITE_URL,
  AUTHOR,
  CONTACT_EMAIL,
  SITE_NAME,
  SOCIAL_LINKS,
} from '@/lib/constants';

export const person = {
  '@type': 'Person',
  name: AUTHOR,
  url: SITE_URL,
  email: CONTACT_EMAIL,
  image: `${SITE_URL}/icon.png`,
  sameAs: Object.values(SOCIAL_LINKS).filter((link): link is string => link !== null),
};

interface ArticleSchemaInput {
  title: string;
  description: string;
  /** Canonical path, e.g. "/blog/<slug>" or "/daily/<slug>". */
  path: string;
  publishedAt: string;
  updatedAt?: string | null;
  image?: string;
  wordCount?: number;
  minutes?: number;
}

export function articleSchema({
  title,
  description,
  path,
  publishedAt,
  updatedAt,
  image,
  wordCount,
  minutes,
}: ArticleSchemaInput) {
  const url = `${SITE_URL}${path}`;
  const safeIso = (s: string | null | undefined) => {
    const d = new Date(s ?? '');
    return isNaN(d.getTime()) ? undefined : d.toISOString();
  };
  const published = safeIso(publishedAt);
  const modified = safeIso(updatedAt ?? publishedAt) ?? published;

  return {
    '@context': 'https://schema.org',
    '@type': 'BlogPosting',
    headline: title,
    description,
    datePublished: published,
    dateModified: modified,
    url,
    mainEntityOfPage: url,
    image: image ?? ogImageUrl(path),
    author: person,
    publisher: person,
    ...(wordCount ? { wordCount } : {}),
    ...(minutes ? { timeRequired: `PT${minutes}M` } : {}),
  };
}

// Emitted once site-wide (root layout) so search engines can resolve the site
// and its author as entities — a knowledge-panel / sitelinks signal.
// One object with a @graph, never a top-level array: a script Safari runs in
// the page (no bundle of ours contains it) reads `@context` off the top-level
// value and threw on the array, an error PostHog recorded on Safari visits.
export function siteSchema() {
  return {
    '@context': 'https://schema.org',
    '@graph': [{ '@type': 'WebSite', name: SITE_NAME, url: SITE_URL }, person],
  };
}
