import { PutObjectCommand } from '@aws-sdk/client-s3';
import { NextRequest, NextResponse } from 'next/server';
import {
  diaryError,
  diaryJson,
  diaryUnavailable,
  requireDiaryHost,
} from '@/lib/diary/guard';
import { purgeStalePhotos } from '@/lib/diary/photos';
import { exportAll } from '@/lib/diary/store';
import { diaryEnv, r2Env } from '@/lib/env';
import { r2 } from '@/lib/r2';
import { timingSafeEqual } from '@/lib/timing';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Photos purged per round, and rounds per night: a bound on one call's work. */
const PURGE_BATCH = 200;
const PURGE_ROUNDS = 5;

/**
 * Nightly backup, called by the ops Worker (docs/ops.md): writes the whole
 * diary, ciphertext only, to the private backup bucket as
 * backups/diary-<UTC date>.json. The Worker holds no database credential; it
 * only knows this token. The response names the object and its size and
 * carries no diary data, so the token is no way to read the diary either.
 *
 * The export lists every photo and audio record, so recovery knows which object
 * (diary/photos/<id>, in this bucket) belongs to which entry. Only once that
 * night's export is stored does it purge photos and audio nobody will see again:
 * uploads no entry claimed, and photos of entries deleted more than 30 days
 * ago (kept that long so a backup from before the delete can still restore
 * them). A failed export purges nothing. Their R2 objects go first, then
 * the records of those whose object is gone, by a script that re-checks
 * each is still stale. An upload is purged only 65 minutes after it was
 * made, while an entry may claim it for 60, so no entry can claim a photo
 * whose bytes are being deleted. A purge that fails after the backup is
 * stored still answers 200, with `purgeFailed: true` (the Worker reads only
 * `key` and `bytes`); what was not purged is tried again the next night.
 * Uploads also purge a few expired ones as they go (lib/diary/photos.ts).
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

  let stored: { key: string; bytes: number; entries: number; photos: number };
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
    stored = {
      key,
      bytes: Buffer.byteLength(body),
      entries: data.entries.length,
      photos: data.photos.length,
    };
  } catch (err) {
    return diaryUnavailable(err);
  }

  // The backup is stored: a purge that fails now is reported, not fatal.
  const now = Date.now();
  let purged = 0;
  let purgeFailed = false;
  try {
    for (let round = 0; round < PURGE_ROUNDS; round++) {
      const result = await purgeStalePhotos({ client: r2, bucket }, now, PURGE_BATCH, {
        trash: true,
      });
      purged += result.purged;
      if (result.failed > 0) purgeFailed = true;
      if (result.purged === 0 || purgeFailed) break;
    }
  } catch {
    purgeFailed = true;
  }
  if (purgeFailed) console.error('[diary] photo cleanup failed');
  return diaryJson({ ...stored, purged, purgeFailed });
}
