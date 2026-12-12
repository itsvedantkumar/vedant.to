// An in-memory stand-in for the R2 S3 client (@/lib/r2's `r2`), installed
// with setR2 from tests/fakes/r2.ts: PutObject, GetObject, DeleteObject and
// DeleteObjects, keyed by bucket and key. GetObject of a missing key throws
// NoSuchKey, as the SDK does. Writes can be made to fail (`putsFail`: every
// PutObject throws a ServiceUnavailable error and stores nothing). Deletes can
// be made to fail: all of them (`deletesFail`, as in an outage) or some keys
// of a DeleteObjects batch (`refusedDeletes`, reported in its Errors as R2
// does).
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  PutObjectCommand,
} from '@aws-sdk/client-s3';

export type FakePut = {
  Bucket: string;
  Key: string;
  Body: string | Uint8Array;
  ContentType?: string;
};

export class FakeR2 {
  objects = new Map<string, Uint8Array<ArrayBuffer>>();
  /** Every PutObject's input, in order. */
  puts: FakePut[] = [];
  /** Every deleted `bucket/key`, in order. */
  deletes: string[] = [];
  /** When set, every PutObject throws and stores nothing. */
  putsFail = false;
  /** When set, every delete command throws. */
  deletesFail = false;
  /** `bucket/key`s a DeleteObjects batch reports as not deleted. */
  refusedDeletes = new Set<string>();

  reset(): void {
    this.objects.clear();
    this.puts.length = 0;
    this.deletes.length = 0;
    this.putsFail = false;
    this.deletesFail = false;
    this.refusedDeletes.clear();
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
      this.objects.set(`${input.Bucket}/${input.Key}`, body);
      return {};
    }
    if (cmd instanceof GetObjectCommand) {
      const body = this.objects.get(`${cmd.input.Bucket}/${cmd.input.Key}`);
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
    if (cmd instanceof DeleteObjectCommand || cmd instanceof DeleteObjectsCommand) {
      if (this.deletesFail) throw new Error('fake r2: delete failed');
    }
    if (cmd instanceof DeleteObjectCommand) {
      this.delete(`${cmd.input.Bucket}/${cmd.input.Key}`);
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
}

function assertFound<T>(value: T | undefined, key: string): asserts value is T {
  if (value === undefined) throw new Error(`fake r2: nothing put at ${key}`);
}
