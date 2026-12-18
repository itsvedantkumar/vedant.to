'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { MUTED_LINK } from '@/components/dashboard/styles';

/**
 * `← admin`, above every dashboard page but the home. On the admin host the
 * home is served at `/` (a rewrite of /dashboard), so both count as home.
 */
export function BackLink() {
  const path = usePathname();
  if (path === '/' || path === '/dashboard') return null;
  return (
    <nav aria-label="dashboard" className="mb-8 text-sm">
      <Link href="/dashboard" className={MUTED_LINK}>
        ← admin
      </Link>
    </nav>
  );
}
