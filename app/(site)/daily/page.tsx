import { ListRow } from '@/components/list-row';
import { getDailyPreviews } from '@/lib/daily';
import { createMetadata } from '@/lib/metadata';
import { formatDate } from '@/lib/date';

export const metadata = createMetadata({
  title: 'Daily',
  description: 'Daily notes, thoughts, and observations.',
  path: '/daily',
});

export const revalidate = false;

export default async function DailyPage() {
  const entries = await getDailyPreviews();

  return (
    <div>
      <h1 className="font-medium text-2xl mb-6 tracking-tight">Daily</h1>
      {entries.length === 0 && (
        <p className="text-gray-500 dark:text-zinc-400">No entries yet.</p>
      )}
      <div className="space-y-3">
        {entries.map(({ slug, entry, excerpt }) => (
          <ListRow key={slug} href={`/daily/${slug}`} date={entry.date} truncate>
            {excerpt || formatDate(entry.date, 'long')}
          </ListRow>
        ))}
      </div>
    </div>
  );
}
