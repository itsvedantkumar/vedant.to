// The test preload must strip live service credentials before any test module
// loads: the Vercel build runs this suite with the production env.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

test('the test preload strips live service credentials', () => {
  const out = execFileSync(
    process.execPath,
    [
      '--import',
      './tests/setup.mjs',
      '-e',
      'console.log(JSON.stringify([process.env.UPSTASH_REDIS_REST_URL ?? null, process.env.RESEND_API_KEY ?? null, process.env.NODE_ENV]))',
    ],
    {
      env: {
        ...process.env,
        UPSTASH_REDIS_REST_URL: 'https://live.example',
        RESEND_API_KEY: 're_live',
        NODE_ENV: 'production',
      },
      encoding: 'utf8',
    }
  );
  assert.deepEqual(JSON.parse(out), [null, null, 'test']);
});
