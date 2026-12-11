import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { sessionSecret, sessionStanding } from '@/lib/auth/guard';
import { DIARY_SETUP_PATH } from '@/lib/auth/next-param';
import { SESSION_COOKIE, verifySession } from '@/lib/auth/session';
import { DiarySetup } from './setup';

/**
 * Where the diary gets its first passkey (docs/diary.md, "Passkeys"): a CMS
 * session mints a one-time code here and carries it to the diary host in the
 * URL fragment. Without a current CMS session, the login page first.
 */
export default async function DiarySetupPage() {
  const session = await verifySession(
    (await cookies()).get(SESSION_COOKIE)?.value,
    sessionSecret()
  );
  if (!session || (await sessionStanding(session)) !== 'current') {
    redirect(`/auth/keystatic?next=${encodeURIComponent(DIARY_SETUP_PATH)}`);
  }
  return <DiarySetup />;
}
