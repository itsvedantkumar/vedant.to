import type { Metadata } from 'next';
import Link from 'next/link';
import { ListRow } from '@/components/list-row';
import { SITE_NAME, SITE_DESCRIPTION, SOCIAL_LINKS } from '@/lib/constants';
import { getPublishedPosts } from '@/lib/posts';
import { getDailyPreviews } from '@/lib/daily';
import { createMetadata } from '@/lib/metadata';
import { formatDate } from '@/lib/date';
import { FOCUS_RING, TEXT_LINK } from '@/lib/styles';

export const metadata: Metadata = {
  ...createMetadata({
    title: SITE_NAME,
    description: SITE_DESCRIPTION,
    path: '/',
  }),
  // absolute bypasses the '%s — <site name>' template so the homepage title is not doubled
  title: { absolute: SITE_NAME },
};

export const revalidate = false;

/** The words of the description that link to a profile. */
const PROFILES: Record<string, { on: string; href: string | null } | undefined> = {
  movies: { on: 'Letterboxd', href: SOCIAL_LINKS.letterboxd },
  music: { on: 'Spotify', href: SOCIAL_LINKS.spotify },
};

function Description() {
  return SITE_DESCRIPTION.split(/\b(movies|music)\b/).map((part) => {
    const profile = PROFILES[part];
    if (!profile?.href) return part;
    return (
      <a
        key={part}
        href={profile.href}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={`${part} on ${profile.on}`}
        className={`${TEXT_LINK} ${FOCUS_RING}`}
      >
        {part}
      </a>
    );
  });
}

export default async function Home() {
  const [recentPosts, recentDaily] = await Promise.all([
    getPublishedPosts().then((p) => p.slice(0, 3)),
    getDailyPreviews(3),
  ]);

  return (
    <section className="space-y-8">
      <div>
        <h1 className="font-medium text-2xl tracking-tight mb-2">{SITE_NAME}</h1>
        <p className="text-gray-600 dark:text-zinc-400">
          <Description />
        </p>
        <p className="mt-2">
          <Link href="/sidequests" className={TEXT_LINK}>
            My Sidequests
          </Link>
        </p>
      </div>

      <div>
        <h2 className="font-medium text-gray-800 dark:text-zinc-200 mb-4">
          Recent Posts
        </h2>
        {recentPosts.length > 0 ? (
          <div className="space-y-3">
            {recentPosts.map(({ slug, entry }) => (
              <ListRow key={slug} href={`/blog/${slug}`} date={entry.publishedAt}>
                {entry.title}
              </ListRow>
            ))}
          </div>
        ) : (
          <p className="text-gray-500 dark:text-zinc-400">No posts yet.</p>
        )}
        <Link
          href="/blog"
          className={`inline-block mt-4 text-sm text-blue-600 dark:text-blue-400 hover:text-blue-700 dark:hover:text-blue-300 transition-colors duration-150 ${FOCUS_RING}`}
        >
          All posts →
        </Link>
      </div>

      <div>
        <h2 className="font-medium text-gray-800 dark:text-zinc-200 mb-4">Daily Diary</h2>
        {recentDaily.length > 0 ? (
          <div className="space-y-3">
            {recentDaily.map(({ slug, entry, excerpt }) => (
              <ListRow key={slug} href={`/daily/${slug}`} date={entry.date} truncate>
                {excerpt || formatDate(entry.date, 'long')}
              </ListRow>
            ))}
          </div>
        ) : (
          <p className="text-gray-500 dark:text-zinc-400">No entries yet.</p>
        )}
        <Link
          href="/daily"
          className={`inline-block mt-4 text-sm text-blue-600 dark:text-blue-400 hover:text-blue-700 dark:hover:text-blue-300 transition-colors duration-150 ${FOCUS_RING}`}
        >
          All entries →
        </Link>
      </div>
    </section>
  );
}
