import { createHash } from 'node:crypto';
import {
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { photoObjectKey, type PhotoStorage } from '@/lib/diary/photos';

/** What one call did; counts and an error name only, never a key or a body. */
export type MirrorResult = {
  /** Objects that belong in the copy. */
  files: number;
  copied: number;
  bytes: number;
  /** Objects still to copy when the deadline came. */
  pending: number;
  failed: number;
  /** The first failure's error name, `unknown` when it is not a plain name. */
  error: string | null;
};

type Listed = { size: number; etag: string };

const EXPORT_KEY = /^backups\/diary-\d{4}-\d{2}-\d{2}\.json$/;
const PLAIN_MD5 = /^[0-9a-f]{32}$/;
const SAFE_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
/**
 * Objects copied at once. One at a time moved about 2.6 MB/s from Vercel to
 * B2 (measured on production), under the 4 MB/s five 40 s calls need for a
 * 1 GiB day; each object is held whole in memory, and files are at most 25 MiB.
 */
const COPIES_AT_ONCE = 3;

/** Every object under `prefix`, by key, following continuation tokens. */
async function list(
  store: PhotoStorage,
  prefix: string,
  into: Map<string, Listed>
): Promise<void> {
  let token: string | undefined;
  do {
    const page = await store.client.send(
      new ListObjectsV2Command({
        Bucket: store.bucket,
        Prefix: prefix,
        ContinuationToken: token,
      })
    );
    for (const { Key, ETag, Size } of page.Contents ?? []) {
      if (!Key) continue;
      into.set(Key, {
        size: Size ?? -1,
        etag: (ETag ?? '').replaceAll('"', '').toLowerCase(),
      });
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
}

async function listAll(store: PhotoStorage): Promise<Map<string, Listed>> {
  const all = new Map<string, Listed>();
  await list(store, 'backups/diary-', all);
  await list(store, 'diary/photos/', all);
  return all;
}

/**
 * Whether the target's `b` holds the source's `a`: equal sizes and, when the
 * source lists a plain MD5 (a single-part upload on R2), the same ETag. A
 * target ETag that is not that MD5 (multipart-style, or other bytes) is
 * copied again; B2 lists the MD5 of a single-part upload.
 */
function same(a: Listed, b: Listed): boolean {
  if (a.size !== b.size) return false;
  return !PLAIN_MD5.test(a.etag) || a.etag === b.etag;
}

/**
 * Copies the diary's second copy forward (docs/diary.md, "Second copy"):
 * every nightly export, newest first, then the file of every id in `ids` (the
 * records an entry claims, live or in the trash), from `source` (R2) to
 * `target` (the mirror bucket) under the same key. Stateless: both stores are
 * listed, and what the target lacks or holds differently is copied,
 * COPIES_AT_ONCE objects at a time, until `deadline` (ms). It never deletes,
 * and the target's key could not remove a stored version.
 *
 * A listing error throws. A failed read or upload is counted and the rest go
 * on; each object is written whole or not at all, so the next call picks up
 * where this one stopped. An export in the target dated after the source's
 * newest can only have been planted with the target's key: each is counted
 * failed as `UnexpectedExport` and left alone.
 */
export async function mirrorDiary(
  source: PhotoStorage,
  target: PhotoStorage,
  ids: string[],
  deadline: number
): Promise<MirrorResult> {
  const [have, copy] = await Promise.all([listAll(source), listAll(target)]);
  const exports = [...have.keys()]
    .filter((key) => EXPORT_KEY.test(key))
    .sort()
    .reverse();
  const files = ids.map(photoObjectKey).filter((key) => have.has(key));
  const wanted = [...exports, ...files];
  const todo = wanted.filter((key) => {
    const there = copy.get(key);
    return !there || !same(have.get(key) as Listed, there);
  });
  const newest = exports[0];
  const planted = newest
    ? [...copy.keys()].filter((key) => EXPORT_KEY.test(key) && key > newest).length
    : 0;

  let copied = 0;
  let bytes = 0;
  let failed = planted;
  let error: string | null = planted > 0 ? 'UnexpectedExport' : null;
  let next = 0;
  const copyOne = async (key: string) => {
    try {
      const got = await source.client.send(
        new GetObjectCommand({ Bucket: source.bucket, Key: key })
      );
      if (!got.Body) throw Object.assign(new Error('empty body'), { name: 'EmptyBody' });
      const body = await got.Body.transformToByteArray();
      const digest = createHash('md5').update(body).digest();
      const listed = (have.get(key) as Listed).etag;
      if (PLAIN_MD5.test(listed) && listed !== digest.toString('hex')) {
        throw Object.assign(new Error('source checksum'), { name: 'SourceChecksum' });
      }
      await target.client.send(
        new PutObjectCommand({
          Bucket: target.bucket,
          Key: key,
          Body: body,
          ContentMD5: digest.toString('base64'),
          ContentType: EXPORT_KEY.test(key)
            ? 'application/json'
            : 'application/octet-stream',
        })
      );
      copied += 1;
      bytes += body.length;
    } catch (err) {
      failed += 1;
      if (error === null) {
        const name = err instanceof Error ? err.name : '';
        error = SAFE_NAME.test(name) ? name : 'unknown';
      }
    }
  };
  // Each worker checks the deadline before it starts another object.
  const worker = async () => {
    while (next < todo.length && Date.now() < deadline) await copyOne(todo[next++]!);
  };
  await Promise.all(Array.from({ length: COPIES_AT_ONCE }, worker));
  return {
    files: wanted.length,
    copied,
    bytes,
    pending: todo.length - copied - (failed - planted),
    failed,
    error,
  };
}
