// Covers lib/diary/crypto.mjs, the diary's whole key hierarchy, with the same
// Web Crypto the browser uses: a data key wrapped by a key derived from the
// passkey's PRF output, the same data key wrapped to the recovery public key,
// and pages sealed under the data key and bound to their day.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PRF_SALT,
  b64u,
  credentialHash,
  entryAad,
  fromB64u,
  generateRecoveryKeyPair,
  importDataKey,
  kekFromPrf,
  newDataKeyBytes,
  open,
  previewAad,
  recoveryKeyId,
  seal,
  unwrapForPasskey,
  unwrapWithRecovery,
  wrapForPasskey,
  wrapForRecovery,
} from '@/lib/diary/crypto.mjs';

const prf = () => crypto.getRandomValues(new Uint8Array(32));
const CID = 'Q0lELWZvci10aGUtdGVzdA';

test('base64url round-trips every byte value without padding', () => {
  const bytes = new Uint8Array(256).map((_, i) => i);
  const text = b64u(bytes);
  assert.match(text, /^[A-Za-z0-9_-]+$/);
  assert.deepEqual(fromB64u(text), bytes);
});

test('the PRF salt is fixed', () => {
  assert.equal(new TextDecoder().decode(PRF_SALT), 'diary/prf/v1');
});

test('a credential hash is stable, 43 characters, and not the id', async () => {
  const a = await credentialHash(CID);
  assert.equal(a, await credentialHash(CID));
  assert.equal(a.length, 43);
  assert.notEqual(a, await credentialHash(`${CID}x`));
});

test('a passkey wrap opens with the same PRF output and the same credential only', async () => {
  const output = prf();
  const raw = newDataKeyBytes();
  const wrap = await wrapForPasskey(await kekFromPrf(output), raw, CID);
  assert.equal(wrap.v, 1);
  assert.equal(wrap.iv.length, 16);
  assert.equal(wrap.ct.length, 64);
  assert.deepEqual(await unwrapForPasskey(await kekFromPrf(output), wrap, CID), raw);
  await assert.rejects(unwrapForPasskey(await kekFromPrf(prf()), wrap, CID));
  // The wrap is bound to its credential: moved under another id, it fails.
  await assert.rejects(unwrapForPasskey(await kekFromPrf(output), wrap, 'other'));
});

test('the recovery private key alone recovers the data key', async () => {
  const { publicJwk, privateJwk } = await generateRecoveryKeyPair();
  assert.deepEqual(Object.keys(publicJwk).sort(), ['crv', 'kty', 'x', 'y']);
  const raw = newDataKeyBytes();
  const record = await wrapForRecovery(publicJwk, raw);
  assert.equal(record.kid, await recoveryKeyId(publicJwk));
  assert.equal(record.kid.length, 16);
  assert.equal(record.epk.length, 87);
  assert.deepEqual(await unwrapWithRecovery(privateJwk, record), raw);
  // A fresh ephemeral key per wrap.
  assert.notEqual((await wrapForRecovery(publicJwk, raw)).epk, record.epk);
});

test('another recovery key cannot open the record', async () => {
  const mine = await generateRecoveryKeyPair();
  const other = await generateRecoveryKeyPair();
  const record = await wrapForRecovery(mine.publicJwk, newDataKeyBytes());
  await assert.rejects(unwrapWithRecovery(other.privateJwk, record), /does not match/);
  // Even with the kid forged to match, the key agreement gives the wrong key.
  await assert.rejects(
    unwrapWithRecovery(other.privateJwk, {
      ...record,
      kid: await recoveryKeyId(other.publicJwk),
    })
  );
});

test('a sealed page opens only as the day it was written for', async () => {
  const key = await importDataKey(newDataKeyBytes());
  const sealed = await seal(key, 'dear diary', entryAad('2026-12-11'));
  assert.equal(sealed.iv.length, 16);
  assert.ok(!sealed.ct.includes('dear'));
  assert.equal(await open(key, sealed, entryAad('2026-12-11')), 'dear diary');
  await assert.rejects(open(key, sealed, entryAad('2026-12-10')));
  await assert.rejects(open(key, sealed, previewAad('2026-12-11')));
  await assert.rejects(
    open(await importDataKey(newDataKeyBytes()), sealed, entryAad('2026-12-11'))
  );
});

test('every seal uses a fresh IV', async () => {
  const key = await importDataKey(newDataKeyBytes());
  const a = await seal(key, 'same', entryAad('2026-12-11'));
  const b = await seal(key, 'same', entryAad('2026-12-11'));
  assert.notEqual(a.iv, b.iv);
  assert.notEqual(a.ct, b.ct);
});

test('the imported data key cannot be exported', async () => {
  const key = await importDataKey(newDataKeyBytes());
  assert.equal(key.extractable, false);
  await assert.rejects(crypto.subtle.exportKey('raw', key));
});
