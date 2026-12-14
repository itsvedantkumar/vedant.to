import { ListRow } from '@/components/list-row';
import { getPublishedPosts } from '@/lib/posts';
import { createMetadata } from '@/lib/metadata';

export const metadata = createMetadata({
  title: 'Blog',
  // The section's name on the old site; the posts are essays, not tech writing.
  description: 'Ramblings & essays.',
  path: '/blog',
});

export const revalidate = false;

export default async function BlogPage() {
  const sortedPosts = await getPublishedPosts();

  return (
    <div>
      <h1 className="font-medium text-2xl mb-6 tracking-tight">Blog</h1>
      {sortedPosts.length === 0 && (
        <p className="text-gray-500 dark:text-zinc-400">No posts yet.</p>
      )}
      <div className="space-y-3">
        {sortedPosts.map(({ slug, entry }) => (
          <ListRow key={slug} href={`/blog/${slug}`} date={entry.publishedAt}>
            {entry.title}
          </ListRow>
        ))}
      </div>
    </div>
  );
}
