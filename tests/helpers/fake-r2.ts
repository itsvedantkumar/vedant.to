// An in-memory stand-in for the R2 S3 client (@/lib/r2's `r2`), installed
// with setR2 from tests/fakes/r2.ts: PutObject, GetObject, ListObjectsV2,
// DeleteObject and DeleteObjects, keyed by bucket and key. GetObject of a
// missing key throws NoSuchKey, as the SDK does. ListObjectsV2 pages 1000 keys
// at a time, sorted, each with its MD5 as a quoted ETag. Writes can be made to
// fail (`putsFail`: every PutObject throws a ServiceUnavailable error and
// stores nothing). Reads can be made to fail per object (`getsFail`: GetObject
// throws InternalError). Deletes can be made to fail: all of them
// (`deletesFail`, as in an outage) or some keys of a DeleteObjects batch
// (`refusedDeletes`, reported in its Errors as R2 does). HeadObject answers an
// object's ContentLength, or throws NotFound for a missing key as the SDK
// does; `headsFail` makes every HeadObject throw an InternalError.
//
// Buckets named in `versioned` keep every version, as B2 does: each PutObject
// adds one, a DeleteObject without a VersionId adds a delete marker (B2's
// hide) so the key drops out of ListObjectsV2 while its versions stay, and
// GetObject takes a VersionId. Write to them through send(), not `objects`.
// ListObjectVersions lists every key newest version first, `versionsPage`
// entries a page; a bucket not versioned lists each object once with
// VersionId "null", as S3 does with versioning off.
import { createHash } from 'node:crypto';
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  PutObjectCommand,
} from '@aws-sdk/client-s3';

export type FakePut = {
  Bucket: string;
  Key: string;
  Body: string | Uint8Array;
  ContentType?: string;
  ContentMD5?: string;
};

const PAGE = 1000;

/** One version of a key in a versioned bucket; `body` null is a delete marker. */
type Version = { VersionId: string; body: Uint8Array<ArrayBuffer> | null };

/** One entry of a ListObjectVersions answer, before it is split by kind. */
type Listed = {
  Key: string;
  VersionId: string;
  IsLatest: boolean;
  body: Uint8Array | null;
};

export class FakeR2 {
  objects = new Map<string, Uint8Array<ArrayBuffer>>();
  /** Every PutObject's input, in order. */
  puts: FakePut[] = [];
  /** Every GetObject's `bucket/key`, in order, those that failed included. */
  gets: string[] = [];
  /** Every deleted `bucket/key`, in order. */
  deletes: string[] = [];
  /** When set, every PutObject throws and stores nothing. */
  putsFail = false;
  /** When set, every delete command throws. */
  deletesFail = false;
  /** `bucket/key`s a DeleteObjects batch reports as not deleted. */
  refusedDeletes = new Set<string>();
  /** `bucket/key`s whose GetObject throws an InternalError. */
  getsFail = new Set<string>();
  /** When set, every HeadObject throws an InternalError. */
  headsFail = false;
  /** Buckets that keep every version, as B2 does. */
  versioned = new Set<string>();
  /** Every version of each `bucket/key` of a versioned bucket, oldest first. */
  history = new Map<string, Version[]>();
  /** Entries a ListObjectVersions page holds. */
  versionsPage = PAGE;
  private nextVersion = 0;

  reset(): void {
    this.versioned.clear();
    this.history.clear();
    this.versionsPage = PAGE;
    this.nextVersion = 0;
    this.objects.clear();
    this.puts.length = 0;
    this.gets.length = 0;
    this.deletes.length = 0;
    this.putsFail = false;
    this.deletesFail = false;
    this.refusedDeletes.clear();
    this.getsFail.clear();
    this.headsFail = false;
  }

  /** The text of the object last put at `key`. */
  text(key: string): string {
    const put = this.puts.findLast((p) => p.Key === key);
    assertFound(put, key);
    return typeof put.Body === 'string' ? put.Body : Buffer.from(put.Body).toString();
  }

  async send(cmd: unknown): Promise<unknown> {
    if (cmd instanceof PutObjectCommand) {
      if (this.putsFail) {
        const err = new Error('fake r2: put failed');
        err.name = 'ServiceUnavailable';
        throw err;
      }
      const input = cmd.input as FakePut;
      this.puts.push(input);
      const body =
        typeof input.Body === 'string'
          ? Buffer.from(input.Body)
          : new Uint8Array(input.Body);
      const at = `${input.Bucket}/${input.Key}`;
      this.objects.set(at, body);
      if (this.versioned.has(input.Bucket)) {
        const VersionId = this.addVersion(at, body);
        return { VersionId };
      }
      return {};
    }
    if (cmd instanceof ListObjectVersionsCommand) {
      return this.listVersions(cmd.input);
    }
    if (cmd instanceof ListObjectsV2Command) {
      const { Bucket, Prefix = '', ContinuationToken } = cmd.input;
      const keys = [...this.objects.keys()]
        .filter((at) => at.startsWith(`${Bucket}/${Prefix}`))
        .map((at) => at.slice(`${Bucket}/`.length))
        .sort();
      const start = ContinuationToken ? Number(ContinuationToken) : 0;
      const page = keys.slice(start, start + PAGE);
      const truncated = start + PAGE < keys.length;
      return {
        Contents: page.map((Key) => {
          const body = this.objects.get(`${Bucket}/${Key}`) as Uint8Array;
          const md5 = createHash('md5').update(body).digest('hex');
          return { Key, ETag: `"${md5}"`, Size: body.length };
        }),
        KeyCount: page.length,
        IsTruncated: truncated,
        NextContinuationToken: truncated ? String(start + PAGE) : undefined,
      };
    }
    if (cmd instanceof GetObjectCommand) {
      this.gets.push(`${cmd.input.Bucket}/${cmd.input.Key}`);
      if (this.getsFail.has(`${cmd.input.Bucket}/${cmd.input.Key}`)) {
        const err = new Error('fake r2: get failed');
        err.name = 'InternalError';
        throw err;
      }
      const { Bucket = '', VersionId } = cmd.input;
      const body =
        VersionId === undefined
          ? this.objects.get(`${Bucket}/${cmd.input.Key}`)
          : this.version(`${Bucket}/${cmd.input.Key}`, VersionId);
      if (!body) {
        const err = new Error('The specified key does not exist.');
        err.name = 'NoSuchKey';
        throw err;
      }
      return {
        ContentLength: body.length,
        Body: {
          transformToWebStream: () => new Blob([body]).stream(),
          transformToByteArray: async () => body,
        },
      };
    }
    if (cmd instanceof HeadObjectCommand) {
      if (this.headsFail) {
        const err = new Error('fake r2: head failed');
        err.name = 'InternalError';
        throw err;
      }
      const body = this.objects.get(`${cmd.input.Bucket}/${cmd.input.Key}`);
      if (!body) {
        const err = new Error('NotFound');
        err.name = 'NotFound';
        throw err;
      }
      return { ContentLength: body.length };
    }
    if (cmd instanceof DeleteObjectCommand || cmd instanceof DeleteObjectsCommand) {
      if (this.deletesFail) throw new Error('fake r2: delete failed');
    }
    if (cmd instanceof DeleteObjectCommand) {
      const at = `${cmd.input.Bucket}/${cmd.input.Key}`;
      if (this.versioned.has(cmd.input.Bucket ?? '')) {
        if (cmd.input.VersionId !== undefined) {
          throw new Error('fake r2: deleting a version is not modelled');
        }
        // B2's hide: a delete marker on top, every version kept.
        this.deletes.push(at);
        this.objects.delete(at);
        return { DeleteMarker: true, VersionId: this.addVersion(at, null) };
      }
      this.delete(at);
      return {};
    }
    if (cmd instanceof DeleteObjectsCommand) {
      const errors = [];
      for (const { Key } of cmd.input.Delete?.Objects ?? []) {
        const at = `${cmd.input.Bucket}/${Key}`;
        if (this.refusedDeletes.has(at)) {
          errors.push({ Key, Code: 'InternalError', Message: 'refused' });
        } else {
          this.delete(at);
        }
      }
      return { Errors: errors };
    }
    throw new Error('fake r2: unsupported command');
  }

  private delete(at: string): void {
    this.deletes.push(at);
    this.objects.delete(at);
  }

  private addVersion(at: string, body: Uint8Array<ArrayBuffer> | null): string {
    this.nextVersion += 1;
    const VersionId = `v${String(this.nextVersion).padStart(8, '0')}`;
    const versions = this.history.get(at) ?? [];
    versions.push({ VersionId, body });
    this.history.set(at, versions);
    return VersionId;
  }

  /** The bytes of one version, or undefined (none, or a delete marker). */
  private version(at: string, versionId: string): Uint8Array<ArrayBuffer> | undefined {
    const bucket = at.slice(0, at.indexOf('/'));
    if (!this.versioned.has(bucket)) {
      return versionId === 'null' ? this.objects.get(at) : undefined;
    }
    return (
      this.history.get(at)?.find((v) => v.VersionId === versionId)?.body ?? undefined
    );
  }

  private listVersions(input: ListObjectVersionsCommand['input']) {
    const { Bucket = '', Prefix = '', KeyMarker, VersionIdMarker } = input;
    const head = `${Bucket}/${Prefix}`;
    const entries: Listed[] = [];
    if (this.versioned.has(Bucket)) {
      for (const at of [...this.history.keys()]
        .filter((k) => k.startsWith(head))
        .sort()) {
        const Key = at.slice(`${Bucket}/`.length);
        // Newest first.
        const versions = (this.history.get(at) as Version[]).toReversed();
        versions.forEach(({ VersionId, body }, i) => {
          entries.push({ Key, VersionId, IsLatest: i === 0, body });
        });
      }
    } else {
      for (const at of [...this.objects.keys()]
        .filter((k) => k.startsWith(head))
        .sort()) {
        const Key = at.slice(`${Bucket}/`.length);
        const body = this.objects.get(at) as Uint8Array;
        entries.push({ Key, VersionId: 'null', IsLatest: true, body });
      }
    }
    // Resume after the marked entry, or after every version of KeyMarker.
    let start = 0;
    if (VersionIdMarker !== undefined) {
      const at = entries.findIndex(
        (e) => e.Key === KeyMarker && e.VersionId === VersionIdMarker
      );
      start = at < 0 ? entries.length : at + 1;
    } else if (KeyMarker !== undefined) {
      const at = entries.findIndex((e) => e.Key > KeyMarker);
      start = at < 0 ? entries.length : at;
    }
    const page = entries.slice(start, start + this.versionsPage);
    const truncated = start + this.versionsPage < entries.length;
    const last = page.at(-1);
    return {
      Versions: page
        .filter((e) => e.body !== null)
        .map(({ Key, VersionId, IsLatest, body }) => ({
          Key,
          VersionId,
          IsLatest,
          // Written in order, one a millisecond.
          LastModified: new Date(Number(VersionId.slice(1)) || 0),
          Size: (body as Uint8Array).length,
          ETag: `"${createHash('md5')
            .update(body as Uint8Array)
            .digest('hex')}"`,
        })),
      DeleteMarkers: page
        .filter((e) => e.body === null)
        .map(({ Key, VersionId, IsLatest }) => ({ Key, VersionId, IsLatest })),
      IsTruncated: truncated,
      NextKeyMarker: truncated ? last?.Key : undefined,
      NextVersionIdMarker: truncated ? last?.VersionId : undefined,
    };
  }
}

function assertFound<T>(value: T | undefined, key: string): asserts value is T {
  if (value === undefined) throw new Error(`fake r2: nothing put at ${key}`);
}
