// Covers getRelyingParty in lib/webauthn/config.ts: in production the CMS
// passkey ceremony runs on the admin host alone, under the site's relying
// party id, so passkeys enrolled before the move keep working.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN_URL, SITE_HOST } from '@/lib/constants';
import { getRelyingParty } from '@/lib/webauthn/config';

const req = (host: string) => ({
  headers: { get: (name: string) => (name === 'host' ? host : null) },
});

afterEach(() => {
  delete process.env.VERCEL_ENV;
});

test('production: the admin origin only, under the site relying party', () => {
  process.env.VERCEL_ENV = 'production';
  const rp = getRelyingParty(req(SITE_HOST));
  assert.equal(rp.rpID, SITE_HOST);
  assert.deepEqual(rp.origins, [ADMIN_URL]);
});

test('local: localhost only, unchanged', () => {
  const rp = getRelyingParty(req('localhost:3000'));
  assert.equal(rp.rpID, 'localhost');
  assert.deepEqual(rp.origins, ['http://localhost:3000', 'http://localhost:3001']);
});
