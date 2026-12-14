import { reader } from './reader';
import { docToExcerpt } from '@/lib/excerpt';

const isPublished = (entry: { date: string; draft: boolean }) =>
  Boolean(entry.date) && !entry.draft;

export async function getPublishedDailyEntries() {
  const entries = await reader.collections.daily.all();
  return entries
    .filter((e) => isPublished(e.entry))
    .sort(
      (a, b) =>
        (new Date(b.entry.date).getTime() || 0) - (new Date(a.entry.date).getTime() || 0)
    );
}

/** One live entry by slug; null for a draft, an undated or a missing entry. */
export async function getPublishedDailyEntry(slug: string) {
  const entry = await reader.collections.daily.read(slug);
  return entry && isPublished(entry) ? entry : null;
}

/** Live entries, newest first, each with its one-line preview; all of them without `limit`. */
export async function getDailyPreviews(limit?: number) {
  const entries = (await getPublishedDailyEntries()).slice(0, limit);
  return Promise.all(
    entries.map(async ({ slug, entry }) => ({
      slug,
      entry,
      excerpt: docToExcerpt(await entry.content()),
    }))
  );
}
