import type { Metadata } from 'next';
import Image from 'next/image';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { DocumentRenderer } from '@keystatic/core/renderer';
import { getPublishedPost, getPublishedPosts, postDescription } from '@/lib/posts';
import { BODY_SIZES, componentBlocks, renderers } from '@/lib/renderers';
import { assetUrl } from '@/lib/asset-path.mjs';
import { createMetadata, coverImageUrl } from '@/lib/metadata';
import { getReadingStats } from '@/lib/reading-time';
import { articleSchema } from '@/lib/json-ld';
import { normalizeDoc } from '@/lib/normalize-doc';
import { PostConsoleArt } from '@/components/post-console-art';
import { ASSETS_URL } from '@/lib/constants';
import { formatDate } from '@/lib/date';
import { FOCUS_RING } from '@/lib/styles';

export const revalidate = false;
// Only the slugs listed below exist; any other answers 404 without a render.
export const dynamicParams = false;

export async function generateStaticParams() {
  const posts = await getPublishedPosts();
  return posts.map(({ slug }) => ({ slug }));
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  try {
    const post = await getPublishedPost(slug);
    if (!post) return {};

    return createMetadata({
      title: post.title,
      description: await postDescription(post),
      path: `/blog/${slug}`,
      publishedAt: post.publishedAt,
      updatedAt: post.updatedAt,
      image: coverImageUrl(post.coverImage),
    });
  } catch (err) {
    console.error('[blog] generateMetadata failed for slug:', slug, err);
    return {};
  }
}

export default async function BlogPost({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  const post = await getPublishedPost(slug);
  if (!post) notFound();

  const raw = await post.content();
  const content = normalizeDoc(raw);
  const { words, minutes } = getReadingStats(slug);

  // Adjacent posts for prev/next navigation (newest-first ordering).
  const all = await getPublishedPosts();
  const idx = all.findIndex((p) => p.slug === slug);
  const newer = idx > 0 ? all[idx - 1] : null;
  const older = idx >= 0 && idx < all.length - 1 ? all[idx + 1] : null;

  const schema = articleSchema({
    title: post.title,
    description: await postDescription(post),
    path: `/blog/${slug}`,
    publishedAt: post.publishedAt,
    updatedAt: post.updatedAt,
    image: coverImageUrl(post.coverImage),
    wordCount: words,
    minutes,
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
      <h1 className="text-2xl font-medium tracking-tight mb-0">{post.title}</h1>
      <div className="flex items-center gap-3 mt-2 mb-8 text-sm text-gray-500 dark:text-zinc-400">
        <span>{formatDate(post.publishedAt, 'long')}</span>
        <span aria-hidden>·</span>
        <span>{minutes} min read</span>
      </div>
      {post.coverImage &&
        (post.coverImage.startsWith('/') || post.coverImage.startsWith(ASSETS_URL)) && (
          <Image
            src={assetUrl(post.coverImage)}
            alt={post.title}
            width={1200}
            height={675}
            priority
            sizes={BODY_SIZES}
            className="w-full aspect-video object-cover rounded-xl mb-10"
          />
        )}
      <article>
        <DocumentRenderer
          document={content}
          renderers={renderers}
          componentBlocks={componentBlocks}
        />
      </article>

      {(newer || older) && (
        <nav
          aria-label="Older and newer posts"
          className="mt-16 flex justify-between gap-4 border-t border-gray-100 pt-6 text-sm dark:border-zinc-800"
        >
          {older ? (
            <Link
              href={`/blog/${older.slug}`}
              className={`group max-w-[45%] ${FOCUS_RING}`}
            >
              <span className="block text-xs text-gray-500 dark:text-zinc-400">
                ← Older
              </span>
              <span className="text-gray-900 dark:text-zinc-100 group-hover:text-blue-600 dark:group-hover:text-blue-400 transition-colors duration-150">
                {older.entry.title}
              </span>
            </Link>
          ) : (
            <span />
          )}
          {newer ? (
            <Link
              href={`/blog/${newer.slug}`}
              className={`group max-w-[45%] text-right ${FOCUS_RING}`}
            >
              <span className="block text-xs text-gray-500 dark:text-zinc-400">
                Newer →
              </span>
              <span className="text-gray-900 dark:text-zinc-100 group-hover:text-blue-600 dark:group-hover:text-blue-400 transition-colors duration-150">
                {newer.entry.title}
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
