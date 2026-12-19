// The PostHog page script's remote config, for the site's own project only.
// PostHog's copy carries `analytics.endpoint: '/i/v0/e/'`, a path tracker
// lists block under any prefix; without that key posthog-js keeps its default
// `/e/` (posthog-core.js `analyticsDefaultEndpoint`), so events go to /mx/e/.
// next.config.mjs leaves this one path out of its /mx rewrite so it lands here.
// The request names the site as its origin, as the browser's own would:
// PostHog sends the replay settings only to an origin the project allows, and
// to any other, or none, `sessionRecording: false`, which leaves replay off.
import { NextRequest, NextResponse } from 'next/server';
import { SITE_URL } from '@/lib/constants';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ token: string }> };

const TIMEOUT_MS = 3000;

function failed(reason: string): NextResponse {
  console.error(`analytics: remote config not served (${reason})`);
  return NextResponse.json({}, { status: 502, headers: { 'Cache-Control': 'no-store' } });
}

export async function GET(_req: NextRequest, { params }: Context): Promise<NextResponse> {
  const { token } = await params;
  const key = process.env.NEXT_PUBLIC_POSTHOG_KEY;
  if (!key || token !== key) {
    return NextResponse.json({ error: 'not found' }, { status: 404 });
  }
  let res: Response;
  let config: unknown;
  try {
    res = await fetch(`https://us.i.posthog.com/array/${key}/config`, {
      headers: { Origin: SITE_URL },
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) return failed(`HTTP ${res.status}`);
    config = await res.json();
  } catch (err) {
    // The error's name only: a message may carry the request.
    return failed(err instanceof Error ? err.name : 'unknown');
  }
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    return failed('not an object');
  }
  delete (config as Record<string, unknown>).analytics;
  const cacheControl = res.headers.get('cache-control');
  return NextResponse.json(config, {
    headers: cacheControl ? { 'Cache-Control': cacheControl } : {},
  });
}
