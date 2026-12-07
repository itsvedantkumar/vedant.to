import type { Metadata } from 'next';
import {
  SITE_URL,
  SITE_NAME,
  AUTHOR,
  TWITTER_HANDLE,
  SITE_DESCRIPTION,
} from '@/lib/constants';
import { assetUrl } from '@/lib/asset-path.mjs';

interface PageMetadataOptions {
  title: string;
  description: string;
  /** Canonical path, e.g. "/blog" */
  path: string;
  /** Override OG image URL. Defaults to the page's static card. */
  image?: string;
  /** For blog posts only */
  publishedAt?: string;
  /** For blog posts only — drives og:article:modified_time */
  updatedAt?: string | null;
}

/**
 * Feed discovery links, emitted as <link rel="alternate"> in <head>.
 *
 * Shared by rootMetadata and createMetadata rather than declared only at the
 * root: Next merges metadata shallowly per top-level key, so a page that sets
 * `alternates` for its canonical URL replaces the root layout's
 * `alternates` object entirely and silently drops these. Every page here
 * sets a canonical, so declaring the types only at the root meant no page
 * ever emitted them.
 */
const FEED_TYPES = {
  'application/rss+xml': '/rss.xml',
  'application/feed+json': '/feed.json',
} as const;

/** The page's static OG card, prerendered by app/og/[[...path]]/route.tsx. */
export function ogImageUrl(path: string): string {
  return `${SITE_URL}/og${path === '/' ? '' : path}`;
}

/** The root layout's metadata; every page's own metadata merges into it. */
export const rootMetadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: {
    default: SITE_NAME,
    template: `%s — ${SITE_NAME}`,
  },
  description: SITE_DESCRIPTION,
  authors: [{ name: AUTHOR, url: SITE_URL }],
  creator: AUTHOR,
  alternates: { types: FEED_TYPES },
  openGraph: {
    siteName: SITE_NAME,
    locale: 'en_US',
    type: 'website',
    images: [{ url: ogImageUrl('/'), width: 1200, height: 630 }],
  },
  twitter: {
    card: 'summary_large_image',
    creator: TWITTER_HANDLE,
    images: [ogImageUrl('/')],
  },
  robots: { index: true, follow: true },
};

/**
 * Absolute URL for a cover image. A CMS upload on the asset host resolves to
 * the key the build uploaded (lib/asset-path.mjs). Anything that isn't
 * already absolute or root-relative is unrecognised data, so we return
 * undefined rather than fabricate a URL — callers fall back to the generated
 * OG image instead of publishing a 404 into metadata, JSON-LD, or the feed.
 */
export function coverImageUrl(coverImage: string | null | undefined): string | undefined {
  if (!coverImage) return undefined;
  if (coverImage.startsWith('https://')) return assetUrl(coverImage);
  if (coverImage.startsWith('/')) return `${SITE_URL}${coverImage}`;
  return undefined;
}

export function createMetadata({
  title,
  description,
  path,
  image,
  publishedAt,
  updatedAt,
}: PageMetadataOptions): Metadata {
  const url = `${SITE_URL}${path}`;
  const ogImage = image ?? ogImageUrl(path);

  return {
    title,
    description,
    alternates: { canonical: path, types: FEED_TYPES },
    openGraph: {
      title,
      description,
      url,
      siteName: SITE_NAME,
      locale: 'en_US',
      type: publishedAt ? 'article' : 'website',
      ...(publishedAt ? { publishedTime: publishedAt } : {}),
      ...(updatedAt ? { modifiedTime: updatedAt } : {}),
      // Only the generated card is known to be 1200×630; a cover is any size.
      images: [
        image
          ? { url: image, alt: title }
          : { url: ogImage, width: 1200, height: 630, alt: title },
      ],
    },
    twitter: {
      card: 'summary_large_image',
      title,
      description,
      creator: TWITTER_HANDLE,
      images: [ogImage],
    },
  };
}
