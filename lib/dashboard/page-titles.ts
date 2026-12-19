// Page path -> what a person would call it, for the analytics dashboard and its
// live endpoint.
import { getPublishedPosts } from '@/lib/posts';
import { getPublishedDailyEntries } from '@/lib/daily';
import { formatDate } from '@/lib/date';
import type { Live } from '@/lib/posthog/query';
import { ogCards } from '@/app/og/cards';

/** Post and daily titles by path. A reader failure leaves the paths. */
export async function pageTitles(): Promise<Map<string, string>> {
  const titles = new Map([['/', 'home page']]);
  try {
    const [posts, daily] = await Promise.all([
      getPublishedPosts(),
      getPublishedDailyEntries(),
    ]);
    for (const { slug, entry } of posts) titles.set(`/blog/${slug}`, entry.title);
    for (const { slug, entry } of daily) {
      titles.set(`/daily/${slug}`, `daily, ${formatDate(entry.date, 'short')}`);
    }
  } catch (err) {
    console.error('analytics: post titles unavailable:', err);
  }
  return titles;
}

/**
 * Every public page's path: the home page, the four sections, each published
 * post and daily entry (the pages with a social card, app/og/cards.ts). Null
 * when the content cannot be read, so the census judges nobody by it.
 */
export async function sitePages(): Promise<ReadonlySet<string> | null> {
  try {
    return new Set((await ogCards()).map((card) => card.path));
  } catch (err) {
    console.error('analytics: site pages unavailable:', err);
    return null;
  }
}

/** The page's title, else its path. */
export function titleOf(titles: Map<string, string>, path: string): string {
  return titles.get(path) ?? path;
}

export type LiveView = {
  people: number;
  perMinute: number[];
  pages: { label: string; people: number }[];
};

/** Live visitors with each page named as a person would say it. */
export function liveView(live: Live, titles: Map<string, string>): LiveView {
  return {
    people: live.people,
    perMinute: live.perMinute,
    pages: live.pages.map(({ path, people }) => ({
      label: titleOf(titles, path),
      people,
    })),
  };
}
