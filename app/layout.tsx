import './globals.css';
import type { Viewport } from 'next';
import { Inter } from 'next/font/google';
import { siteSchema } from '@/lib/json-ld';
import { rootMetadata } from '@/lib/metadata';
import { EasterEgg } from '@/components/easter-egg';

const inter = Inter({ subsets: ['latin'], display: 'swap' });

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#ffffff' },
    { media: '(prefers-color-scheme: dark)', color: '#09090b' },
  ],
};

export const metadata = rootMetadata;

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // Escape </script> breakout vectors in JSON-LD
  const siteJsonLd = JSON.stringify(siteSchema()).replace(/</g, '\\u003c');

  return (
    <html lang="en" className={inter.className}>
      <body className="antialiased tracking-tight">
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: siteJsonLd }}
        />
        {children}
        <EasterEgg />
      </body>
    </html>
  );
}
