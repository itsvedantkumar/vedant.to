import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { DocumentRenderer } from '@keystatic/core/renderer';
import { getPublishedDailyEntries, getPublishedDailyEntry } from '@/lib/daily';
import { componentBlocks, renderers } from '@/lib/renderers';
import { createMetadata } from '@/lib/metadata';
import { articleSchema } from '@/lib/json-ld';
import { normalizeDoc } from '@/lib/normalize-doc';
import { formatDate } from '@/lib/date';
import { FOCUS_RING } from '@/lib/styles';
import { PostConsoleArt } from '@/components/post-console-art';

export const revalidate = false;
// Only the slugs listed below exist; any other answers 404 without a render.
export const dynamicParams = false;

export async function generateStaticParams() {
  const entries = await getPublishedDailyEntries();
  return entries.map(({ slug }) => ({ slug }));
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  try {
    const entry = await getPublishedDailyEntry(slug);
    if (!entry) return {};

    const dateLabel = formatDate(entry.date, 'long');

    return createMetadata({
      title: dateLabel,
      description: `A daily note from ${dateLabel}`,
      path: `/daily/${slug}`,
      publishedAt: entry.date,
    });
  } catch (err) {
    console.error('[daily] generateMetadata failed for slug:', slug, err);
    return {};
  }
}

export default async function DailyEntry({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const entry = await getPublishedDailyEntry(slug);
  if (!entry) notFound();

  const raw = await entry.content();
  const content = normalizeDoc(raw);

  const all = await getPublishedDailyEntries();
  const idx = all.findIndex((e) => e.slug === slug);
  const newer = idx > 0 ? all[idx - 1] : null;
  const older = idx >= 0 && idx < all.length - 1 ? all[idx + 1] : null;

  const dateLabel = formatDate(entry.date, 'long');
  const schema = articleSchema({
    title: dateLabel,
    description: `A daily note from ${dateLabel}`,
    path: `/daily/${slug}`,
    publishedAt: entry.date,
  });

  return (
    <section>
      <PostConsoleArt slug={slug} />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: JSON.stringify(schema).replace(/</g, '\\u003c'),
        }}
      />
      <h1 className="text-2xl font-medium tracking-tight mb-8">{dateLabel}</h1>
      <article>
        <DocumentRenderer
          document={content}
          renderers={renderers}
          componentBlocks={componentBlocks}
        />
      </article>

      {(newer || older) && (
        <nav
          aria-label="Older and newer entries"
          className="mt-16 flex justify-between gap-4 border-t border-gray-100 pt-6 text-sm dark:border-zinc-800"
        >
          {older ? (
            <Link
              href={`/daily/${older.slug}`}
              className={`group max-w-[45%] ${FOCUS_RING}`}
            >
              <span className="block text-xs text-gray-500 dark:text-zinc-400">
                ← Older
              </span>
              <span className="text-gray-900 dark:text-zinc-100 group-hover:text-blue-600 dark:group-hover:text-blue-400 transition-colors duration-150">
                {formatDate(older.entry.date, 'short')}
              </span>
            </Link>
          ) : (
            <span />
          )}
          {newer ? (
            <Link
              href={`/daily/${newer.slug}`}
              className={`group max-w-[45%] text-right ${FOCUS_RING}`}
            >
              <span className="block text-xs text-gray-500 dark:text-zinc-400">
                Newer →
              </span>
              <span className="text-gray-900 dark:text-zinc-100 group-hover:text-blue-600 dark:group-hover:text-blue-400 transition-colors duration-150">
                {formatDate(newer.entry.date, 'short')}
              </span>
            </Link>
          ) : (
            <span />
          )}
        </nav>
      )}
    </section>
  );
}
