import { NextResponse } from 'next/server';
import { jsonError } from '@/lib/auth/guard';
import { hasDashboardSession } from '@/lib/dashboard/session';
import { liveView, pageTitles } from '@/lib/dashboard/page-titles';
import { posthogQueryEnv } from '@/lib/env';
import { fetchLive } from '@/lib/posthog/query';
import { includeMineSchema } from '@/lib/validation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Who is on the site right now, for the analytics page's "right now" card,
 * which asks once a minute while its tab is visible. The proxy gates
 * /api/dashboard/*; the session is checked again here, before PostHog is asked
 * anything. Answers counts and page titles only: visitor ids stay in mapLive.
 * `?me=1` counts V's own visitors too; automated ones never count.
 */
export async function GET(req: Request): Promise<NextResponse> {
  if (!(await hasDashboardSession())) return jsonError(401, 'unauthorized');
  const env = posthogQueryEnv();
  if (!env) return jsonError(503, 'analytics not connected');
  const mine = includeMineSchema.parse(
    new URL(req.url).searchParams.get('me') ?? undefined
  );
  try {
    const [live, titles] = await Promise.all([
      fetchLive(env, { mine, pending: [] }),
      pageTitles(),
    ]);
    return NextResponse.json(liveView(live, titles), {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (err) {
    // Error type and message only, as the page logs a failed card: never the key or a body.
    const detail = err instanceof Error ? `${err.name}: ${err.message}` : 'unknown';
    console.error(`analytics: live failed (${detail})`);
    return jsonError(502, 'PostHog did not answer');
  }
}
