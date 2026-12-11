// An in-memory stand-in for the R2 S3 client (@/lib/r2's `r2`), installed
// with setR2 from tests/fakes/r2.ts: PutObject, GetObject and DeleteObject,
// keyed by bucket and key. GetObject of a missing key throws NoSuchKey, as
// the SDK does.
import {
  DeleteObjectCommand,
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

  reset(): void {
    this.objects.clear();
    this.puts.length = 0;
    this.deletes.length = 0;
  }

  /** The text of the object last put at `key`. */
  text(key: string): string {
    const put = this.puts.findLast((p) => p.Key === key);
    assertFound(put, key);
    return typeof put.Body === 'string' ? put.Body : Buffer.from(put.Body).toString();
  }

  async send(cmd: unknown): Promise<unknown> {
    if (cmd instanceof PutObjectCommand) {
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
    if (cmd instanceof DeleteObjectCommand) {
      const at = `${cmd.input.Bucket}/${cmd.input.Key}`;
      this.deletes.push(at);
      this.objects.delete(at);
      return {};
    }
    throw new Error('fake r2: unsupported command');
  }
}

function assertFound<T>(value: T | undefined, key: string): asserts value is T {
  if (value === undefined) throw new Error(`fake r2: nothing put at ${key}`);
}
