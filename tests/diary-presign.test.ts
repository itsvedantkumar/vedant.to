// lib/diary/presign.ts: SigV4 query signing for the diary's direct storage
// links. The known answer is AWS's own worked example ("Authenticating
// Requests: Using Query Parameters (AWS Signature Version 4)", An Example),
// with the example keys that page documents.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { presign } from '@/lib/diary/presign';

const AWS_EXAMPLE = {
  method: 'GET',
  endpoint: 'https://examplebucket.s3.amazonaws.com',
  path: '/test.txt',
  region: 'us-east-1',
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  seconds: 86_400,
  now: new Date('2013-05-24T00:00:00Z'),
} as const;

const signature = (url: string) => new URL(url).searchParams.get('X-Amz-Signature');

test("AWS's published example gives the published link", () => {
  assert.equal(
    presign(AWS_EXAMPLE),
    'https://examplebucket.s3.amazonaws.com/test.txt' +
      '?X-Amz-Algorithm=AWS4-HMAC-SHA256' +
      '&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request' +
      '&X-Amz-Date=20130524T000000Z' +
      '&X-Amz-Expires=86400' +
      '&X-Amz-SignedHeaders=host' +
      '&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404'
  );
});

test('the signature binds the path, the method and every signed header', () => {
  const base = signature(presign(AWS_EXAMPLE));
  const withHeader = (value: string) =>
    presign({ ...AWS_EXAMPLE, headers: { 'Content-Length': value } });
  for (const [what, url] of [
    ['path', presign({ ...AWS_EXAMPLE, path: '/test2.txt' })],
    ['method', presign({ ...AWS_EXAMPLE, method: 'PUT' })],
    ['expiry', presign({ ...AWS_EXAMPLE, seconds: 300 })],
    ['host', presign({ ...AWS_EXAMPLE, endpoint: 'https://other.s3.amazonaws.com' })],
    ['header', withHeader('10')],
  ] as const) {
    assert.notEqual(signature(url), base, what);
  }
  assert.notEqual(signature(withHeader('10')), signature(withHeader('11')));
  // Header names are lower-cased and values trimmed before signing.
  assert.equal(signature(withHeader(' 10 ')), signature(withHeader('10')));
  assert.equal(
    new URL(withHeader('10')).searchParams.get('X-Amz-SignedHeaders'),
    'content-length;host'
  );
});

test('a path is encoded per segment and a port stays in the signed host', () => {
  const url = new URL(
    presign({
      ...AWS_EXAMPLE,
      endpoint: 'http://127.0.0.1:9000',
      path: '/bucket/diary/photos/a b+c',
    })
  );
  assert.equal(url.origin, 'http://127.0.0.1:9000');
  assert.equal(url.pathname, '/bucket/diary/photos/a%20b%2Bc');
  assert.notEqual(
    url.searchParams.get('X-Amz-Signature'),
    signature(
      presign({
        ...AWS_EXAMPLE,
        endpoint: 'http://127.0.0.1:9001',
        path: '/bucket/diary/photos/a b+c',
      })
    )
  );
});
