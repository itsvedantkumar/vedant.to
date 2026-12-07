// Stands in for lib/reader.ts: the posts and daily collections answer with the
// records the test puts in `content`, so no fixture touches content/.
type Entry = { slug: string; entry: unknown };

export const content: { posts: Entry[]; daily: Entry[] } = { posts: [], daily: [] };

function collection(key: 'posts' | 'daily') {
  return {
    all: async () => content[key],
    read: async (slug: string) =>
      content[key].find((r) => r.slug === slug)?.entry ?? null,
  };
}

export const reader = {
  collections: { posts: collection('posts'), daily: collection('daily') },
};
