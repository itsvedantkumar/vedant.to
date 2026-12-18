import { notFound } from 'next/navigation';
import { WritingEditor } from '@/components/dashboard/writing-editor';
import { requireDashboardSession } from '@/lib/dashboard/session';
import { writingIdSchema } from '@/lib/validation';
import {
  WritingSealError,
  WritingsNotConfiguredError,
  getWriting,
  type Writing,
} from '@/lib/writings/store';

export const metadata = { title: 'note' };

const ERRORS = {
  'not configured': "writings isn't set up yet.",
  'does not open':
    "this note doesn't open: it was changed outside the app, or WRITINGS_KEY changed.",
  unavailable: "this note didn't load, try again in a minute.",
} as const;

async function load(id: string): Promise<Writing | null | keyof typeof ERRORS> {
  try {
    return await getWriting(id);
  } catch (err) {
    if (err instanceof WritingsNotConfiguredError) return 'not configured';
    if (err instanceof WritingSealError) return 'does not open';
    console.error(
      `[writings] note unavailable (${err instanceof Error ? err.name : 'unknown'})`
    );
    return 'unavailable';
  }
}

export default async function WritingPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const raw = (await params).id;
  await requireDashboardSession(`/dashboard/writings/${encodeURIComponent(raw)}`);
  const id = writingIdSchema.safeParse(raw);
  if (!id.success) notFound();

  const note = await load(id.data);
  if (note === null) notFound();
  if (typeof note === 'string') {
    return <p className="text-red-600 dark:text-red-400">{ERRORS[note]}</p>;
  }
  return <WritingEditor key={note.id} id={note.id} title={note.title} body={note.body} />;
}
