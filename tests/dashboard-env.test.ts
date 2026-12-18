// The dashboard's server-only env groups: the PostHog query credentials and
// the proxycheck key for visitor networks. A malformed value must read as
// unset, so analytics degrades instead of throwing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { posthogQueryEnv, proxycheckKey } from '@/lib/env';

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

test('proxycheckKey: the key when set, undefined when unset, empty or malformed', () => {
  withEnv({ PROXYCHECK_API_KEY: 'pc_test_key' }, () => {
    assert.equal(proxycheckKey(), 'pc_test_key');
  });
  withEnv({ PROXYCHECK_API_KEY: undefined }, () =>
    assert.equal(proxycheckKey(), undefined)
  );
  withEnv({ PROXYCHECK_API_KEY: '' }, () => assert.equal(proxycheckKey(), undefined));
  withEnv({ PROXYCHECK_API_KEY: 'k'.repeat(4097) }, () =>
    assert.equal(proxycheckKey(), undefined)
  );
});

test('.env.example lists the dashboard variables', () => {
  const text = readFileSync(new URL('../.env.example', import.meta.url), 'utf8');
  const lines = text.split('\n');
  for (const name of [
    'POSTHOG_PERSONAL_API_KEY',
    'POSTHOG_PROJECT_ID',
    'PROXYCHECK_API_KEY',
  ]) {
    assert.ok(lines.includes(`${name}=`), name);
  }
});
