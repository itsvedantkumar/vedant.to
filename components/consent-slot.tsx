'use client';

import { lazy, Suspense, useState, useSyncExternalStore } from 'react';
import { usePathname } from 'next/navigation';
import { isTrackedPath } from '@/lib/analytics';
import { consentState } from '@/lib/consent';

// The literal is inlined at build time: with the switch off this is null and
// the banner's module is never part of the build.
const ConsentBanner =
  process.env.NEXT_PUBLIC_ANALYTICS_CONSENT === 'eu'
    ? lazy(() => import('@/components/consent-banner'))
    : null;

const noChange = () => () => {};

/** Whether the proxy asked this reader (its `consent=ask` cookie); never on the server. */
function asked(): boolean {
  return (
    consentState({
      mode: process.env.NEXT_PUBLIC_ANALYTICS_CONSENT,
      country: null,
      cookieHeader: document.cookie,
    }) === 'ask'
  );
}

/**
 * Where the consent banner goes on the public site: rendered only after
 * hydration, for a reader the proxy asked, on a page analytics would see.
 */
export function ConsentSlot() {
  const pathname = usePathname();
  const isAsked = useSyncExternalStore(noChange, asked, () => false);
  const [answered, setAnswered] = useState(false);
  if (!ConsentBanner || !isAsked || answered || !isTrackedPath(pathname ?? '')) {
    return null;
  }
  return (
    <Suspense fallback={null}>
      <ConsentBanner onAnswer={() => setAnswered(true)} />
    </Suspense>
  );
}
