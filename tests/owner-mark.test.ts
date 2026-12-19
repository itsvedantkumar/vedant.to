// Covers the owner mark in lib/auth/session.ts: the signed `own` cookie that
// makes a browser "you" in analytics. Only a mark this server signed and that
// has not expired counts; nothing a visitor can write, and no session token,
// may pass for one, and a mark must never pass for a session.
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  OWNER_TTL_SEC,
  bytesToB64Url,
  signOwnerMark,
  signSession,
  verifyOwnerMark,
  verifySession,
} from '@/lib/auth/session';

const SECRET = randomBytes(32).toString('hex');

/** A token signed with SECRET carrying any payload, the way the module signs one. */
async function signRaw(payload: unknown): Promise<string> {
  const body = bytesToB64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(SECRET),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
  return `${body}.${bytesToB64Url(new Uint8Array(sig))}`;
}

const now = () => Math.floor(Date.now() / 1000);

test('a signed mark is the owner, for 400 days', async () => {
  const mark = await signOwnerMark(SECRET);
  assert.equal(await verifyOwnerMark(mark, SECRET), true);
  const [body] = mark.split('.');
  const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  assert.equal(payload.sub, 'owner-mark');
  assert.ok(Math.abs(payload.exp - (now() + OWNER_TTL_SEC)) <= 2);
  assert.equal(OWNER_TTL_SEC, 400 * 86_400);
});

test('the old unsigned own=1, and other made-up values, are not the owner', async () => {
  for (const value of ['1', 'true', '', 'a.b', 'x'.repeat(40), `${'a'.repeat(20)}.`]) {
    assert.equal(await verifyOwnerMark(value, SECRET), false, value);
  }
  assert.equal(await verifyOwnerMark(undefined, SECRET), false);
});

test('a real session token in `own` is not the owner, and a mark is no session', async () => {
  const session = await signSession({ m: 'passkey', cid: 'abc' }, SECRET);
  assert.equal(await verifyOwnerMark(session, SECRET), false);
  const mark = await signOwnerMark(SECRET);
  assert.equal(await verifySession(mark, SECRET), null);
});

test('an expired mark, or one at its exact expiry, is not the owner', async () => {
  const expired = await signRaw({ v: 1, sub: 'owner-mark', exp: now() - 1 });
  const boundary = await signRaw({ v: 1, sub: 'owner-mark', exp: now() });
  assert.equal(await verifyOwnerMark(expired, SECRET), false);
  assert.equal(await verifyOwnerMark(boundary, SECRET), false);
});

test('a mark with the wrong version or no expiry is not the owner', async () => {
  for (const payload of [
    { v: 2, sub: 'owner-mark', exp: now() + 60 },
    { v: 1, sub: 'owner-mark' },
    { v: 1, sub: 'owner-mark', exp: String(now() + 60) },
    null,
    'owner-mark',
  ]) {
    assert.equal(await verifyOwnerMark(await signRaw(payload), SECRET), false);
  }
});

test('a mark under another secret, or with no secret, is not the owner', async () => {
  const mark = await signOwnerMark('another-secret-entirely-at-least-32-chars');
  assert.equal(await verifyOwnerMark(mark, SECRET), false);
  assert.equal(await verifyOwnerMark(await signOwnerMark(SECRET), undefined), false);
  assert.equal(await verifyOwnerMark(await signOwnerMark(SECRET), ''), false);
});

test('a tampered or oversized mark is not the owner, and nothing throws', async () => {
  const mark = await signOwnerMark(SECRET);
  const [body, sig] = mark.split('.');
  const forged = bytesToB64Url(
    new TextEncoder().encode(
      JSON.stringify({ v: 1, sub: 'owner-mark', exp: now() + 10 * OWNER_TTL_SEC })
    )
  );
  assert.equal(await verifyOwnerMark(`${forged}.${sig}`, SECRET), false);
  assert.equal(await verifyOwnerMark(`${body}.${sig.slice(0, -2)}`, SECRET), false);
  assert.equal(await verifyOwnerMark(`${body}.${'A'.repeat(600)}`, SECRET), false);
  for (const junk of ['%%%.%%%', '!!.??', `${body}.${sig}.x`, '....']) {
    assert.equal(await verifyOwnerMark(junk, SECRET), false, junk);
  }
});
