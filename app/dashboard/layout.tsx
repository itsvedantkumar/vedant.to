// Per-request render: the proxy's nonce CSP needs a fresh nonce on every page.
export const dynamic = 'force-dynamic';

import type { Metadata } from 'next';
import { Suspense } from 'react';
import { redirect } from 'next/navigation';
import { BackLink } from '@/components/dashboard/back-link';
import { hasDashboardSession, loginPath } from '@/lib/dashboard/session';

export const metadata: Metadata = {
  title: 'admin',
  robots: { index: false, follow: false },
};

/**
 * The owner's back office. The proxy gates every path under it; this checks
 * the session again so a proxy mistake never opens it. Each page checks too,
 * with its own path, since a layout does not re-render on client navigation.
 */
export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  if (!(await hasDashboardSession())) redirect(loginPath('/dashboard'));
  return (
    <div className="min-h-screen bg-white text-gray-900 dark:bg-zinc-950 dark:text-zinc-200">
      {/* One narrow column; a page opts into the wide card grid by rendering data-wide. */}
      <main className="max-w-[60ch] p-8 has-[[data-wide]]:max-w-6xl has-[[data-wide]]:px-4 sm:has-[[data-wide]]:px-8">
        {/* It reads the search params, which need a Suspense boundary. */}
        <Suspense fallback={null}>
          <BackLink />
        </Suspense>
        {children}
      </main>
    </div>
  );
}
