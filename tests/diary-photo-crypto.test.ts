// Covers the photo half of lib/diary/crypto.mjs: a photo's bytes sealed under
// the data key as raw `iv(12) || ciphertext+tag` (the R2 object body), bound
// to its id, opened in the browser with the same Web Crypto.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, randomBytes } from 'node:crypto';
import {
  audioAad,
  importDataKey,
  newDataKeyBytes,
  openBytes,
  photoAad,
  sealBytes,
  videoAad,
} from '@/lib/diary/crypto.mjs';

const PHOTO = 'UGhvdG8tZm9yLXRl';
const bytes = () => crypto.getRandomValues(new Uint8Array(5000));

test('the photo binding is diary/photo/v1|<id>', () => {
  assert.equal(photoAad(PHOTO), `diary/photo/v1|${PHOTO}`);
});

test('a sealed photo is iv, then ciphertext and tag, and opens to the same bytes', async () => {
  const key = await importDataKey(newDataKeyBytes());
  const plain = bytes();
  const sealed = await sealBytes(key, plain, photoAad(PHOTO));
  assert.equal(sealed.length, 12 + plain.length + 16);
  assert.deepEqual(await openBytes(key, sealed, photoAad(PHOTO)), plain);
  // A fresh iv each time.
  const again = await sealBytes(key, plain, photoAad(PHOTO));
  assert.notDeepEqual(again.subarray(0, 12), sealed.subarray(0, 12));
});

test('the layout is plain AES-256-GCM: what node:crypto seals, the browser opens', async () => {
  const raw = newDataKeyBytes();
  const key = await importDataKey(raw.slice());
  const plain = bytes();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', raw, iv);
  cipher.setAAD(Buffer.from(photoAad(PHOTO)));
  const body = Buffer.concat([
    iv,
    cipher.update(plain),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  assert.deepEqual(await openBytes(key, new Uint8Array(body), photoAad(PHOTO)), plain);
});

test('a photo opens only as the id it was sealed for, under its own key', async () => {
  const key = await importDataKey(newDataKeyBytes());
  const sealed = await sealBytes(key, bytes(), photoAad(PHOTO));
  await assert.rejects(openBytes(key, sealed, photoAad('A'.repeat(16))));
  const other = await importDataKey(newDataKeyBytes());
  await assert.rejects(openBytes(other, sealed, photoAad(PHOTO)));
  const flipped = sealed.slice();
  flipped[20] ^= 1;
  await assert.rejects(openBytes(key, flipped, photoAad(PHOTO)));
  await assert.rejects(openBytes(key, sealed.subarray(0, 27), photoAad(PHOTO)));
});

test('video parts are sealed under their own label, never a photo or audio one', async () => {
  assert.equal(videoAad('x'), 'diary/video/v1|x');
  const key = await importDataKey(newDataKeyBytes());
  const plain = bytes();
  const sealed = await sealBytes(key, plain, videoAad(PHOTO));
  await assert.rejects(openBytes(key, sealed, audioAad(PHOTO)));
  await assert.rejects(openBytes(key, sealed, photoAad(PHOTO)));
  await assert.rejects(openBytes(key, sealed, videoAad('A'.repeat(16))));
  assert.deepEqual(await openBytes(key, sealed, videoAad(PHOTO)), plain);
});
