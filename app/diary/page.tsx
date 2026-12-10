import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { DiaryApp } from '@/components/diary/diary-app';
import { isDiaryHost } from '@/lib/diary/host';

/** The diary exists on its own host only; /diary on the site is a 404. */
export default async function DiaryPage() {
  if (!isDiaryHost((await headers()).get('host'))) notFound();
  return <DiaryApp />;
}
