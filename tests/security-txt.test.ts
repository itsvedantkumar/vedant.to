// Covers app/.well-known/security.txt: its Expires is computed when the file
// is built, so it stays valid (in the future, under a year out per RFC 9116)
// however long ago a date was last typed in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GET } from '@/app/.well-known/security.txt/route';

const DAY = 86_400_000;

test('Expires is in the future and under a year from the build', async (t) => {
  const now = Date.parse('2027-06-01T12:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  const body = await (await GET()).text();
  const expires = Date.parse(body.match(/^Expires: (.+)$/m)?.[1] ?? '');
  assert.ok(expires > now + 90 * DAY, `Expires ${new Date(expires).toISOString()}`);
  assert.ok(expires < now + 365 * DAY, `Expires ${new Date(expires).toISOString()}`);
});
