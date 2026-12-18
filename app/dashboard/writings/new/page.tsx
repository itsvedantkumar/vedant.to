import { WritingEditor } from '@/components/dashboard/writing-editor';
import { requireDashboardSession } from '@/lib/dashboard/session';

export const metadata = { title: 'new note' };

export default async function NewWritingPage() {
  await requireDashboardSession('/dashboard/writings/new');
  return <WritingEditor />;
}
