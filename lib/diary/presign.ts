/**
 * Signed storage links (docs/diary.md): AWS Signature Version 4 in the query
 * string, service `s3`, payload `UNSIGNED-PAYLOAD`, as R2's S3 API accepts.
 * Server only. Small on purpose, and checked against AWS's own worked example
 * (tests/diary-presign.test.ts): a presigner package signs headers under
 * rules that differ by option, which is harder to audit than this.
 */

import { createHash, createHmac } from 'node:crypto';

export type PresignOptions = {
  method: 'GET' | 'PUT';
  /** The S3 API's origin, e.g. `https://<account>.r2.cloudflarestorage.com`. */
  endpoint: string;
  /** Path style: `/<bucket>/<key>`, unencoded. */
  path: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** How long the link works, in seconds. */
  seconds: number;
  now: Date;
  /** Headers the request must carry with exactly these values; `host` is always signed. */
  headers?: Record<string, string>;
};

/** RFC 3986 encoding, as SigV4 wants: everything but `A-Za-z0-9-._~`. */
const encode = (s: string) =>
  encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );

const hmac = (key: string | Buffer, data: string) =>
  createHmac('sha256', key).update(data).digest();

/** The link for `o.method` on `o.path`, valid `o.seconds` from `o.now`. */
export function presign(o: PresignOptions): string {
  const { origin, host } = new URL(o.endpoint);
  // 2013-05-24T00:00:00.000Z → 20130524T000000Z
  const date = o.now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const day = date.slice(0, 8);
  const scope = `${day}/${o.region}/s3/aws4_request`;

  const headers = new Map([['host', host]]);
  for (const [name, value] of Object.entries(o.headers ?? {})) {
    headers.set(name.toLowerCase(), value.trim());
  }
  const names = [...headers.keys()].sort();
  const signedHeaders = names.join(';');

  const uri = o.path.split('/').map(encode).join('/');
  // Already in sorted order, as the canonical query must be.
  const query = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${o.accessKeyId}/${scope}`],
    ['X-Amz-Date', date],
    ['X-Amz-Expires', String(o.seconds)],
    ['X-Amz-SignedHeaders', signedHeaders],
  ]
    .map(([k, v]) => `${k}=${encode(v)}`)
    .join('&');

  const canonical = [
    o.method,
    uri,
    query,
    names.map((n) => `${n}:${headers.get(n)}\n`).join(''),
    signedHeaders,
    'UNSIGNED-PAYLOAD',
  ].join('\n');
  const toSign = [
    'AWS4-HMAC-SHA256',
    date,
    scope,
    createHash('sha256').update(canonical).digest('hex'),
  ].join('\n');

  let key = hmac(`AWS4${o.secretAccessKey}`, day);
  for (const part of [o.region, 's3', 'aws4_request']) key = hmac(key, part);
  const signature = createHmac('sha256', key).update(toSign).digest('hex');
  return `${origin}${uri}?${query}&X-Amz-Signature=${signature}`;
}
