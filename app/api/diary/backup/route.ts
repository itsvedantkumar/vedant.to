import { PutObjectCommand } from '@aws-sdk/client-s3';
import { NextRequest, NextResponse } from 'next/server';
import {
  diaryError,
  diaryJson,
  diaryUnavailable,
  requireDiaryHost,
} from '@/lib/diary/guard';
import { exportAll } from '@/lib/diary/store';
import { diaryEnv, r2Env } from '@/lib/env';
import { r2 } from '@/lib/r2';
import { timingSafeEqual } from '@/lib/timing';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Nightly backup, called by the ops Worker (docs/ops.md): writes the whole
 * diary, ciphertext only, to the private backup bucket as
 * backups/diary-<UTC date>.json. The Worker holds no database credential; it
 * only knows this token. The response names the object and its size and
 * carries no diary data, so the token is no way to read the diary either.
 *
 * Not rate limited: the token is 256 random bits, and metering would spend
 * Upstash commands on every guess. Nothing reaches Redis or R2 before the
 * token matches.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  const offHost = requireDiaryHost(req);
  if (offHost) return offHost;

  let token: string | undefined;
  try {
    token = diaryEnv().DIARY_BACKUP_TOKEN;
  } catch {
    token = undefined;
  }
  const bucket = r2Env().backupBucketName;
  if (!token || !bucket || !r2) return diaryError(503, 'backup not configured');

  const sent = req.headers.get('authorization') ?? '';
  if (!sent.startsWith('Bearer ') || !timingSafeEqual(sent.slice(7), token)) {
    return diaryError(401, 'unauthorized');
  }

  try {
    const data = await exportAll();
    const body = JSON.stringify(data);
    const key = `backups/diary-${data.exportedAt.slice(0, 10)}.json`;
    await r2.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentType: 'application/json',
      })
    );
    return diaryJson({
      key,
      bytes: Buffer.byteLength(body),
      days: Object.keys(data.body).length,
    });
  } catch (err) {
    return diaryUnavailable(err);
  }
}
