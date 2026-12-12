import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { DiaryApp } from '@/components/diary/diary-app';
import { isDiaryHost } from '@/lib/diary/host';

/** The record screen, /record on the diary host only; /diary/record on the site is a 404. */
export default async function DiaryRecordPage() {
  if (!isDiaryHost((await headers()).get('host'))) notFound();
  return <DiaryApp start="record" />;
}
