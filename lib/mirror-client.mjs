// The S3 client for the diary's second copy (Backblaze B2, docs/diary.md),
// shared by the app (lib/mirror.ts) and the scripts. Plain ESM so the Node
// scripts can import it without a build step.
import { S3Client } from '@aws-sdk/client-s3';

/**
 * @param {{ endpoint: string; region: string; accessKeyId: string; secretAccessKey: string }} config
 */
export function mirrorClient({ endpoint, region, accessKeyId, secretAccessKey }) {
  return new S3Client({
    region,
    endpoint,
    credentials: { accessKeyId, secretAccessKey },
    forcePathStyle: true,
    // The SDK's default CRC32 trailers are not something B2 promises to take;
    // uploads carry Content-MD5 instead.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
}
