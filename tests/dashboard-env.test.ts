// The dashboard's server-only env group: the PostHog query credentials. A
// malformed value must read as unset (null), so analytics degrades to its
// "not connected" state instead of throwing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { posthogQueryEnv } from '@/lib/env';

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
  for (const name of ['POSTHOG_PERSONAL_API_KEY', 'POSTHOG_PROJECT_ID']) {
    assert.ok(lines.includes(`${name}=`), name);
  }
});
