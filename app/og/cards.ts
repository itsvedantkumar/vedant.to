import { SITE_NAME } from '@/lib/constants';
import { getPublishedPosts } from '@/lib/posts';
import { getPublishedDailyEntries } from '@/lib/daily';
import { formatDate } from '@/lib/date';

export interface OgCard {
  /** Canonical path of the page the card belongs to, e.g. "/blog/x". */
  path: string;
  title: string;
}

/**
 * Every page that has a social card: the home page, the four sections, and
 * each published post and daily entry. app/og/[[...path]]/route.tsx
 * prerenders exactly these at build, and nothing else answers under /og.
 */
export async function ogCards(): Promise<OgCard[]> {
  const [posts, daily] = await Promise.all([
    getPublishedPosts(),
    getPublishedDailyEntries(),
  ]);
  return [
    { path: '/', title: SITE_NAME },
    { path: '/blog', title: 'Blog' },
    { path: '/daily', title: 'Daily' },
    { path: '/quotes', title: 'Quotes' },
    { path: '/sidequests', title: 'Sidequests' },
    ...posts.map(({ slug, entry }) => ({ path: `/blog/${slug}`, title: entry.title })),
    ...daily.map(({ slug, entry }) => ({
      path: `/daily/${slug}`,
      title: formatDate(entry.date, 'long'),
    })),
  ];
}
