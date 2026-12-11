// lib/env.ts r2 group: the S3 endpoint is Cloudflare's for the account unless
// R2_ENDPOINT (tests only: the diary e2e's local fake) says otherwise.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { r2Env } from '@/lib/env';

const KEYS = ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_ENDPOINT'];

afterEach(() => {
  for (const key of KEYS) delete process.env[key];
});

function configure(extra: Record<string, string> = {}) {
  Object.assign(process.env, {
    R2_ACCOUNT_ID: 'acct123',
    R2_ACCESS_KEY_ID: 'key',
    R2_SECRET_ACCESS_KEY: 'secret',
    ...extra,
  });
}

test('unset, the endpoint is the account on Cloudflare R2', () => {
  configure();
  assert.equal(r2Env().credentials?.endpoint, 'https://acct123.r2.cloudflarestorage.com');
});

test('empty counts as unset', () => {
  configure({ R2_ENDPOINT: '' });
  assert.equal(r2Env().credentials?.endpoint, 'https://acct123.r2.cloudflarestorage.com');
});

test('R2_ENDPOINT replaces it', () => {
  configure({ R2_ENDPOINT: 'http://127.0.0.1:9000' });
  assert.equal(r2Env().credentials?.endpoint, 'http://127.0.0.1:9000');
});

test('a malformed R2_ENDPOINT is refused, not used', () => {
  configure({ R2_ENDPOINT: 'not a url' });
  assert.throws(() => r2Env(), /Invalid environment for r2 — R2_ENDPOINT/);
});
