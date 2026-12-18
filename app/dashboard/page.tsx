import Link from 'next/link';
import { SignOut } from '@/components/dashboard/sign-out';
import { QUIET_BUTTON } from '@/components/dashboard/styles';
import { requireDashboardSession } from '@/lib/dashboard/session';
import { FOCUS_RING } from '@/lib/styles';

const TOOLS = [
  { href: '/keystatic', name: 'editor', what: 'blog, daily, quotes' },
  { href: '/dashboard/writings', name: 'writings', what: 'your private notes' },
  { href: '/dashboard/analytics', name: 'analytics', what: 'who read what' },
] as const;

/** One job: get the owner to the right tool in one tap. */
export default async function DashboardHome() {
  await requireDashboardSession('/dashboard');
  return (
    <>
      <h1 className="font-medium text-2xl tracking-tight mb-8">admin</h1>
      <ul className="divide-y divide-gray-100 dark:divide-zinc-800">
        {TOOLS.map((t) => (
          <li key={t.href}>
            <Link
              href={t.href}
              // The editor is Keystatic's own app: a full load, not a client transition.
              prefetch={t.href === '/keystatic' ? false : undefined}
              className={`group flex items-baseline gap-4 py-3 ${FOCUS_RING}`}
            >
              <span className="w-[100px] shrink-0 text-gray-900 group-hover:text-blue-600 dark:text-zinc-100 dark:group-hover:text-blue-400 transition-colors">
                {t.name}
              </span>
              <span className="text-sm text-gray-500 dark:text-zinc-400">{t.what}</span>
            </Link>
          </li>
        ))}
      </ul>
      <footer className="mt-12 flex items-center gap-4">
        <Link href="/auth/keystatic/enroll" className={QUIET_BUTTON}>
          passkeys
        </Link>
        <SignOut />
      </footer>
    </>
  );
}
