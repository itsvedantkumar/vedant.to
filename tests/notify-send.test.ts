// Covers notifySecurityEvent's failure handling. The alert is the detection
// layer for credential changes, so a send that fails must at least leave a log
// line, and it must never throw into the route that scheduled it. Resend is
// real here; only the network under it is stubbed.
import { afterEach, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';

const API_KEY = 're_test_key_never_logged';
process.env.RESEND_API_KEY = API_KEY;
process.env.KEYSTATIC_ALERT_EMAIL = 'owner@example.com';
// Dynamic import: notify.ts builds its Resend client from the env at import time.
const { notifySecurityEvent } = await import('@/lib/auth/notify');

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Our own log lines so far; Resend adds its own outside production. */
function spyAlertLogs(t: TestContext): () => unknown[][] {
  const spy = t.mock.method(console, 'error', () => {});
  return () =>
    spy.mock.calls
      .map((c) => c.arguments)
      .filter((args) => String(args[0]).startsWith('[keystatic-auth]'));
}

test('an API error from Resend is logged by name and status, without the key', async (t) => {
  const alertLogs = spyAlertLogs(t);
  globalThis.fetch = async () =>
    Response.json(
      { name: 'validation_error', statusCode: 403, message: 'domain is not verified' },
      { status: 403 }
    );
  assert.equal(await notifySecurityEvent('new passkey', 'body'), false);
  const logs = alertLogs();
  assert.equal(logs.length, 1);
  const line = JSON.stringify(logs[0]);
  assert.match(line, /validation_error/);
  assert.match(line, /403/);
  assert.doesNotMatch(line, new RegExp(API_KEY));
});

test('a network failure is logged and does not throw', async (t) => {
  const alertLogs = spyAlertLogs(t);
  globalThis.fetch = async () => {
    throw new TypeError('fetch failed');
  };
  assert.equal(await notifySecurityEvent('new passkey', 'body'), false);
  assert.equal(alertLogs().length, 1);
});

test('a delivered alert logs nothing', async (t) => {
  const alertLogs = spyAlertLogs(t);
  globalThis.fetch = async () => Response.json({ id: 'email-1' });
  assert.equal(await notifySecurityEvent('new passkey', 'body'), true);
  assert.equal(alertLogs().length, 0);
});
