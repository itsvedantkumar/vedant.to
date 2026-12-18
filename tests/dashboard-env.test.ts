// The dashboard's two server-only env groups: the writings sealing key and the
// PostHog query credentials. A malformed value must read as unset (null), so
// the feature degrades to its "not set up" state instead of throwing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { posthogQueryEnv, writingsKey } from '@/lib/env';

function withEnv(vars: Record<string, string | undefined>, fn: () => void): void {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const KEY_32 = Buffer.alloc(32, 7).toString('base64');

test('writingsKey: 32 bytes of base64 decode to the key', () => {
  withEnv({ WRITINGS_KEY: KEY_32 }, () => {
    const key = writingsKey();
    assert.ok(key);
    assert.equal(key.length, 32);
    assert.ok(key.equals(Buffer.alloc(32, 7)));
  });
});

test('writingsKey: unset, empty, wrong length or not base64 is null', () => {
  for (const value of [
    undefined,
    '',
    Buffer.alloc(16, 1).toString('base64'),
    Buffer.alloc(33, 1).toString('base64'),
    'not base64 at all!!',
    `${KEY_32}$`,
  ]) {
    withEnv({ WRITINGS_KEY: value }, () =>
      assert.equal(writingsKey(), null, String(value))
    );
  }
});

test('posthogQueryEnv: both set gives key and project id', () => {
  withEnv({ POSTHOG_PERSONAL_API_KEY: 'phx_abc', POSTHOG_PROJECT_ID: '12345' }, () => {
    assert.deepEqual(posthogQueryEnv(), { key: 'phx_abc', projectId: '12345' });
  });
});

test('posthogQueryEnv: one missing or a non-digit project id is null', () => {
  const cases: Record<string, string | undefined>[] = [
    { POSTHOG_PERSONAL_API_KEY: 'phx_abc', POSTHOG_PROJECT_ID: undefined },
    { POSTHOG_PERSONAL_API_KEY: undefined, POSTHOG_PROJECT_ID: '12345' },
    { POSTHOG_PERSONAL_API_KEY: '', POSTHOG_PROJECT_ID: '12345' },
    { POSTHOG_PERSONAL_API_KEY: 'phx_abc', POSTHOG_PROJECT_ID: '12a45' },
    { POSTHOG_PERSONAL_API_KEY: 'phx_abc', POSTHOG_PROJECT_ID: '../1' },
  ];
  for (const vars of cases) {
    withEnv(vars, () => assert.equal(posthogQueryEnv(), null, JSON.stringify(vars)));
  }
});

test('.env.example lists the dashboard variables', () => {
  const text = readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
  const lines = text.split('\n');
  for (const name of ['WRITINGS_KEY', 'POSTHOG_PERSONAL_API_KEY', 'POSTHOG_PROJECT_ID']) {
    assert.ok(lines.includes(`${name}=`), name);
  }
});
