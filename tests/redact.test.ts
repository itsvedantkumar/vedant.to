// Covers lib/redact.ts: the private key that opens the redacted lines is only
// ever stored locked under the password.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateRecoveryKeyPair } from '@/lib/diary/crypto.mjs';
import { parseWrappedKey, unwrapRedactKey, wrapRedactKey } from '@/lib/redact';

const PASSWORD = 'correct horse battery staple';
const { privateJwk } = await generateRecoveryKeyPair();
const wrapped = await wrapRedactKey(privateJwk, PASSWORD);

test('the right password gives the key back', async () => {
  assert.deepEqual(await unwrapRedactKey(wrapped, PASSWORD), privateJwk);
});

test('the wrapped key shows neither the key nor the password', () => {
  const blob = JSON.stringify(wrapped);
  const bytes = Buffer.from(wrapped.data, 'base64').toString('latin1');
  assert.ok(!blob.includes(PASSWORD));
  assert.ok(!blob.includes(privateJwk.d!) && !bytes.includes(privateJwk.d!));
});

test('a wrong password resolves to null, not a throw', async () => {
  assert.equal(await unwrapRedactKey(wrapped, 'wrong'), null);
  assert.equal(await unwrapRedactKey(wrapped, ''), null);
});

test('a changed byte resolves to null', async () => {
  const bytes = Buffer.from(wrapped.data, 'base64');
  bytes[0] ^= 0xff;
  const tampered = { ...wrapped, data: bytes.toString('base64') };
  assert.equal(await unwrapRedactKey(tampered, PASSWORD), null);
});

test('fresh salt and iv per wrap', async () => {
  const again = await wrapRedactKey(privateJwk, PASSWORD);
  assert.notEqual(again.salt, wrapped.salt);
  assert.notEqual(again.iv, wrapped.iv);
  assert.notEqual(again.data, wrapped.data);
});

test('parseWrappedKey takes what wrapRedactKey made and nothing else', () => {
  assert.deepEqual(parseWrappedKey(JSON.stringify(wrapped)), wrapped);
  for (const raw of [
    undefined,
    '',
    'not json',
    'null',
    '{}',
    JSON.stringify({ ...wrapped, salt: 'AA==' }),
    JSON.stringify({ ...wrapped, iv: 'AA==' }),
    JSON.stringify({ ...wrapped, data: 'AA==' }),
    JSON.stringify({ ...wrapped, data: 'not base64!' }),
  ]) {
    assert.equal(parseWrappedKey(raw), null, String(raw).slice(0, 40));
  }
});
