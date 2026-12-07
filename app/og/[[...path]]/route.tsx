import { ImageResponse } from 'next/og';
import { SITE_HOST } from '@/lib/constants';
import { ogCards } from '../cards';

// /og/<canonical path> is the card for that page; /og alone is the home page's.
// Every card is rendered once at build. Any other path is a 404 that runs no
// function, so nobody can make the site render an image on demand.
export const dynamicParams = false;

export async function generateStaticParams() {
  return (await ogCards()).map(({ path }) => ({ path: path.split('/').filter(Boolean) }));
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ path?: string[] }> }
) {
  const { path = [] } = await params;
  const key = `/${path.join('/')}`;
  const card = (await ogCards()).find((c) => c.path === key);
  if (!card) return new Response('Not Found', { status: 404 });

  return new ImageResponse(
    <div
      style={{
        height: '100%',
        width: '100%',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'flex-start',
        justifyContent: 'center',
        backgroundColor: '#09090b', // zinc-950
        padding: '80px',
      }}
    >
      <div
        style={{
          display: 'flex',
          fontSize: 32,
          fontWeight: 600,
          color: '#d4d4d8', // zinc-300
          marginBottom: 40,
        }}
      >
        {SITE_HOST}
      </div>
      <div
        style={{
          display: 'flex',
          fontSize: 72,
          fontWeight: 800,
          letterSpacing: '-0.05em',
          color: 'white',
          lineHeight: 1.1,
          maxWidth: '900px',
        }}
      >
        {card.title}
      </div>
    </div>,
    { width: 1200, height: 630 }
  );
}
