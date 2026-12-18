import Link from 'next/link';
import { ListRow } from '@/components/list-row';
import { MUTED_LINK } from '@/components/dashboard/styles';
import { requireDashboardSession } from '@/lib/dashboard/session';
import {
  WritingsNotConfiguredError,
  listWritings,
  type WritingSummary,
} from '@/lib/writings/store';

export const metadata = { title: 'writings' };

async function load(): Promise<WritingSummary[] | 'not configured' | 'unavailable'> {
  try {
    return await listWritings();
  } catch (err) {
    if (err instanceof WritingsNotConfiguredError) return 'not configured';
    console.error(
      `[writings] list unavailable (${err instanceof Error ? err.name : 'unknown'})`
    );
    return 'unavailable';
  }
}

export default async function WritingsPage() {
  await requireDashboardSession('/dashboard/writings');
  const notes = await load();

  return (
    <>
      <div className="mb-8 flex items-baseline justify-between">
        <h1 className="font-medium text-2xl tracking-tight">writings</h1>
        {Array.isArray(notes) && (
          <Link href="/dashboard/writings/new" className={MUTED_LINK}>
            new
          </Link>
        )}
      </div>
      {notes === 'not configured' ? (
        <p className="text-gray-500 dark:text-zinc-400">
          writings isn&apos;t set up yet.
        </p>
      ) : notes === 'unavailable' ? (
        <p className="text-red-600 dark:text-red-400">
          writings didn&apos;t load, try again in a minute.
        </p>
      ) : notes.length === 0 ? (
        <p className="text-gray-500 dark:text-zinc-400">nothing written yet.</p>
      ) : (
        <ul className="space-y-3">
          {notes.map((n) => (
            <li key={n.id}>
              <ListRow href={`/dashboard/writings/${n.id}`} date={n.updatedAt} truncate>
                {n.title || 'untitled'}
              </ListRow>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
