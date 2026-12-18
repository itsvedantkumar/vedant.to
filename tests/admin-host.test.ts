// Covers lib/admin/host.ts: which Host headers count as the admin host. Only a
// production deployment has one; everywhere else the dashboard and the editor
// are served by path on the default host.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_HOST, DIARY_HOST, SITE_HOST } from '@/lib/constants';
import { isAdminHost } from '@/lib/admin/host';

afterEach(() => {
  delete process.env.VERCEL_ENV;
});

test('production: the configured admin host only, any case, any port', () => {
  process.env.VERCEL_ENV = 'production';
  assert.equal(isAdminHost(ADMIN_HOST), true);
  assert.equal(isAdminHost(ADMIN_HOST.toUpperCase()), true);
  assert.equal(isAdminHost(`${ADMIN_HOST}:443`), true);
  for (const host of [
    SITE_HOST,
    DIARY_HOST,
    `${ADMIN_HOST}.evil.com`,
    `x${ADMIN_HOST}`,
    'admin.localhost:3000',
    '',
    null,
    undefined,
  ]) {
    assert.equal(isAdminHost(host), false, String(host));
  }
});

for (const env of ['preview', 'development', undefined] as const) {
  test(`${env ?? 'local'}: no admin host at all`, () => {
    if (env) process.env.VERCEL_ENV = env;
    for (const host of [ADMIN_HOST, 'admin.localhost', 'localhost:3000', SITE_HOST]) {
      assert.equal(isAdminHost(host), false, host);
    }
  });
}
