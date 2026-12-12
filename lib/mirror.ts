import type { PhotoStorage } from '@/lib/diary/photos';
import { diaryMirrorEnv, type DiaryMirrorEnv } from '@/lib/env';
import { mirrorClient } from '@/lib/mirror-client.mjs';

let env: DiaryMirrorEnv | null = null;
// Log, never throw: the mirror route imports this and would 500 on a bad
// value. It answers 503 instead, which the ops Worker mails as a failure.
try {
  env = diaryMirrorEnv();
} catch {
  console.error('diary mirror misconfigured: DIARY_MIRROR_* invalid, mirror disabled');
}

/**
 * The diary's second copy (Backblaze B2, docs/diary.md "Second copy"), or
 * null unless all five DIARY_MIRROR_* are set. Its key can list and write,
 * never read or delete.
 */
export const mirror: PhotoStorage | null = env
  ? { client: mirrorClient(env), bucket: env.bucket }
  : null;
