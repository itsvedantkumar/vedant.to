import { NextRequest, NextResponse } from 'next/server';
import { diaryJson, diaryUnavailable, requireDiaryAccess } from '@/lib/diary/guard';
import {
  addAgent,
  agentExpiresAt,
  listAgents,
  removeExpiredAgent,
} from '@/lib/diary/store';
import { DIARY_BODY_MAX, diaryAgentCreateBodySchema, parseJson } from '@/lib/validation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * How recent the passkey unlock must be to connect an agent. A link reads and
 * writes the whole diary, so a session left open, refreshed for hours, is not
 * enough to mint one.
 */
const CONNECT_FRESH_SEC = 5 * 60;

/**
 * The connections, newest first: names and times only, never the hash or
 * wrap, each with when its link expires. A link already past its idle days
 * is removed here rather than listed: it can never work again (removed only
 * if a use or keep did not just save it).
 */
export async function GET(req: NextRequest): Promise<NextResponse> {
  const auth = await requireDiaryAccess(req, { read: true });
  if (!auth.ok) return auth.response;
  try {
    const now = Date.now();
    const listed = (await listAgents()).map(({ id, label, tz, at, used, kept }) => ({
      id,
      label,
      tz,
      at,
      used,
      expiresAt: agentExpiresAt({ at, used, kept }),
    }));
    const expired = listed.filter((agent) => now > agent.expiresAt);
    await Promise.all(
      expired.map((agent) => removeExpiredAgent(agent.id, agent.at, now))
    );
    const agents = listed.filter((agent) => now <= agent.expiresAt);
    return diaryJson({ agents }, 200, auth.refresh);
  } catch (err) {
    return diaryUnavailable(err);
  }
}

/**
 * Connects an agent. The browser made the link's secret, wrapped the data key
 * under it and sends only the secret's hash and that wrap; the secret itself
 * never reaches the server until an agent uses the link. The store checks in
 * the same script that the passkey is still current, so a removal racing this
 * request connects nothing.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  const auth = await requireDiaryAccess(req, { body: DIARY_BODY_MAX, manage: true });
  if (!auth.ok) return auth.response;
  if (Math.floor(Date.now() / 1000) - auth.session.auth > CONNECT_FRESH_SEC) {
    return diaryJson({ error: 'unlock again' }, 401, auth.refresh);
  }
  const parsed = await parseJson(req, diaryAgentCreateBodySchema, {
    invalid: { includeIssues: false },
  });
  if (!parsed.ok) return parsed.response;

  const { id, hash, wrap, label, tz } = parsed.data;
  try {
    const result = await addAgent(
      id,
      { v: 1, hash, wrap, label, tz, at: Date.now() },
      auth.session.cid
    );
    if (result === 'added') return diaryJson({ ok: true }, 201, auth.refresh);
    const error =
      result === 'exists'
        ? 'already exists'
        : result === 'full'
          ? 'too many agents'
          : result === 'gone'
            ? 'no such passkey'
            : 'not set up';
    return diaryJson({ error }, 409, auth.refresh);
  } catch (err) {
    return diaryUnavailable(err);
  }
}
