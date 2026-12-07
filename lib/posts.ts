import { reader } from './reader';
import { docToExcerpt } from '@/lib/excerpt';

// Single source of truth for "what's live": published, not a draft, sorted
// newest-first. Every listing (home, blog, RSS, JSON feed, sitemap, search)
// goes through this so draft/unpublished posts can never leak.
export async function getPublishedPosts() {
  const posts = await reader.collections.posts.all();
  return posts
    .filter((p) => p.entry.publishedAt && !p.entry.draft)
    .sort(
      (a, b) =>
        (new Date(b.entry.publishedAt).getTime() || 0) -
        (new Date(a.entry.publishedAt).getTime() || 0)
    );
}

// The one description a post publishes under: page metadata, JSON-LD, RSS and
// JSON Feed. A CMS save may leave the excerpt empty, so the body's opening
// words stand in; the body is only read when they are needed.
export async function postDescription(entry: {
  excerpt: string;
  content: () => Promise<readonly unknown[]>;
}): Promise<string> {
  return entry.excerpt.trim() || docToExcerpt(await entry.content(), 30);
}
