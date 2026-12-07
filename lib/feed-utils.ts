import { getPublishedPosts, postDescription } from '@/lib/posts';
import { getPublishedDailyEntries } from '@/lib/daily';
import { formatDate } from '@/lib/date';
import { SITE_URL } from '@/lib/constants';
import { docToExcerpt } from '@/lib/excerpt';

export const FEED_CACHE_CONTROL = 'public, max-age=3600, stale-while-revalidate=86400';

export function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export async function getPublishedContent() {
  const [posts, daily] = await Promise.all([
    getPublishedPosts(),
    getPublishedDailyEntries(),
  ]);
  return { posts, daily };
}

// The shared surface across rss.xml and feed.json: which entries are
// published, how post + daily items merge, and the date they sort by.
// Serialization (XML vs JSON Feed shape) stays in each route — they are
// not the same format and shouldn't be forced to look like one.
export type FeedItem = {
  title: string;
  url: string;
  excerpt: string;
  date: Date;
  updatedAt?: Date;
  coverImage?: string | null;
};

export async function getSortedFeedItems(): Promise<FeedItem[]> {
  const { posts, daily } = await getPublishedContent();

  const postItems = posts.map(async ({ slug, entry }): Promise<FeedItem> => ({
    title: entry.title,
    url: `${SITE_URL}/blog/${slug}`,
    excerpt: await postDescription(entry),
    date: new Date(entry.publishedAt),
    updatedAt: entry.updatedAt ? new Date(entry.updatedAt) : undefined,
    coverImage: entry.coverImage,
  }));

  const dailyItems = daily.map(async ({ slug, entry }): Promise<FeedItem> => ({
    title: formatDate(entry.date, 'long'),
    url: `${SITE_URL}/daily/${slug}`,
    excerpt: docToExcerpt(await entry.content()),
    date: new Date(entry.date),
  }));

  return (await Promise.all([...postItems, ...dailyItems])).sort(
    (a, b) => b.date.getTime() - a.date.getTime()
  );
}
