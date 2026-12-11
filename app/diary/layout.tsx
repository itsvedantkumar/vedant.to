// The diary (docs/diary.md). Reached only through next.config.mjs's beforeFiles
// rewrite of `/` on the diary host (proxy.ts answers 404 to a direct /diary);
// force-dynamic so every request's CSP nonce matches what is rendered. No nav
// and no footer: this is outside the (site) group.
import type { Metadata } from 'next';

export const dynamic = 'force-dynamic';

// Overrides every field the root metadata sets that could describe or index
// the diary: no description, no social cards, no canonical, no feeds.
export const metadata: Metadata = {
  title: { absolute: 'diary' },
  description: null,
  robots: { index: false, follow: false, nocache: true },
  openGraph: null,
  twitter: null,
  alternates: null,
  manifest: null,
  authors: null,
  creator: null,
  publisher: null,
  keywords: null,
};

export default function DiaryLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-screen bg-white text-gray-900 dark:bg-zinc-950 dark:text-zinc-200">
      {children}
    </div>
  );
}
