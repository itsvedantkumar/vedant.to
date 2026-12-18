'use client';

import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import { MUTED_LINK } from '@/components/dashboard/styles';

const VISITORS = '/dashboard/analytics/visitors';

/** Where a page's back link goes and what it says. */
function backOf(path: string): { href: string; label: string; keep: boolean } {
  if (path.startsWith(`${VISITORS}/`))
    return { href: VISITORS, label: '← visitors', keep: true };
  if (path === VISITORS)
    return { href: '/dashboard/analytics', label: '← analytics', keep: true };
  return { href: '/dashboard', label: '← admin', keep: false };
}

/**
 * The back link above every dashboard page but the home: `← admin`, or one
 * step up inside analytics' visitor pages, keeping the range and whether the
 * owner's own visitors are counted. On the admin host the home is served at
 * `/` (a rewrite of /dashboard), so both count as home.
 */
export function BackLink() {
  const path = usePathname();
  const search = useSearchParams();
  if (path === '/' || path === '/dashboard') return null;
  const { href, label, keep } = backOf(path);
  const carried = new URLSearchParams();
  if (keep) {
    for (const name of ['range', 'me']) {
      const value = search.get(name);
      if (value) carried.set(name, value);
    }
  }
  const query = carried.toString();
  return (
    <nav aria-label="dashboard" className="mb-8 text-sm">
      <Link href={query ? `${href}?${query}` : href} className={MUTED_LINK}>
        {label}
      </Link>
    </nav>
  );
}
