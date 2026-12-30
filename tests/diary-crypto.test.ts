// Covers lib/diary/crypto.mjs, the diary's whole key hierarchy, with the same
// Web Crypto the browser uses: a data key wrapped by a key derived from the
// passkey's PRF output, the same data key wrapped to the recovery public key
// and to each agent link's secret, and entries sealed under the data key and
// bound to their id.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, hkdfSync } from 'node:crypto';
import {
  PRF_SALT,
  agentSecretHash,
  agentWrapId,
  b64u,
  credentialHash,
  entryAad,
  fromB64u,
  generateRecoveryKeyPair,
  importDataKey,
  kekFromAgentSecret,
  kekFromPrf,
  manageProof,
  manageProofHash,
  newAgentToken,
  newDataKeyBytes,
  newEntryId,
  open,
  recoveryKeyId,
  seal,
  unwrapForPasskey,
  unwrapWithRecovery,
  wrapForPasskey,
  wrapForRecovery,
} from '@/lib/diary/crypto.mjs';
import { diaryAgentTokenSchema, diaryIdSchema } from '@/lib/validation';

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

// The record was made by the code that wrote the ones in the database. If this
// fails, those can no longer be opened with the recovery key.
test('a recovery record made before sealTo existed still opens', async () => {
  const privateJwk = {
    kty: 'EC',
    crv: 'P-256',
    x: 'km8l4zXSzy48sMECL2ChtoKKVlmEA-spg46KYJbv88Y',
    y: 'gj-UXcKyJK-qlKrRm_I37JO0sKLFO2I3QKiqw4k0Rvw',
    d: 'hqP8UQHuwTqBZcbw-T7qhAbMJBhy224Z2LZGg4NEHKk',
  };
  const record = {
    v: 1,
    kid: 'cIccIvUYCZgHwkCe',
    epk: 'BJtmFnUXqjpFQkRWTho3q_ecv1Vb5sBaNbFho0tNDzfnUhS-XGtS7vqgOtK1abe7TVngkpMkYEo3i_7QMLMdmek',
    iv: 'm8zzzOCaPRaLf_tA',
    ct: 'FPcUxV7T9YYI5gHxTuyGQ8pKYOweOt_Gm9YQVOhFAVil19EVf5N6XJBq3VkUfpSy',
    at: 1798647556032,
  } as const;
  const raw = Uint8Array.from({ length: 32 }, (_, i) => i);
  assert.deepEqual(await unwrapWithRecovery(privateJwk, record), raw);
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

test('a sealed entry opens only as the id it was written for', async () => {
  const key = await importDataKey(newDataKeyBytes());
  const a = newEntryId();
  const b = newEntryId();
  assert.equal(entryAad(a), `diary/entry/v2|${a}`);
  const sealed = await seal(key, 'dear diary', entryAad(a));
  assert.equal(sealed.iv.length, 16);
  assert.ok(!sealed.ct.includes('dear'));
  assert.equal(await open(key, sealed, entryAad(a)), 'dear diary');
  // Moved under another id, it fails: the server cannot swap entries.
  await assert.rejects(open(key, sealed, entryAad(b)));
  await assert.rejects(open(await importDataKey(newDataKeyBytes()), sealed, entryAad(a)));
});

test('an entry id is 16 base64url characters and fresh each time', () => {
  const ids = new Set(Array.from({ length: 50 }, () => newEntryId()));
  assert.equal(ids.size, 50);
  for (const id of ids) assert.equal(diaryIdSchema.safeParse(id).success, true, id);
});

test('an agent token is <id>.<secret>, the shape the link route accepts', () => {
  const { id, secret, token } = newAgentToken();
  assert.equal(diaryIdSchema.safeParse(id).success, true);
  assert.equal(secret.length, 32);
  assert.equal(token, `${id}.${b64u(secret)}`);
  assert.equal(diaryAgentTokenSchema.safeParse(token).success, true);
  const other = newAgentToken();
  assert.notEqual(other.id, id);
  assert.notDeepEqual(other.secret, secret);
});

test('the agent secret hash is its SHA-256, 43 base64url characters', async () => {
  const { secret } = newAgentToken();
  const hash = await agentSecretHash(secret);
  assert.match(hash, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(hash, b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', secret))));
  assert.equal(await agentSecretHash(secret), hash);
  assert.notEqual(await agentSecretHash(newAgentToken().secret), hash);
});

test('an agent wrap opens with its own secret and id only', async () => {
  const { id, secret } = newAgentToken();
  const raw = newDataKeyBytes();
  assert.equal(agentWrapId(id), `agent:${id}`);
  const wrap = await wrapForPasskey(
    await kekFromAgentSecret(secret),
    raw,
    agentWrapId(id)
  );
  // A fresh derivation from the same secret opens it.
  assert.deepEqual(
    await unwrapForPasskey(await kekFromAgentSecret(secret), wrap, agentWrapId(id)),
    raw
  );
  // Another link's secret does not.
  await assert.rejects(
    unwrapForPasskey(
      await kekFromAgentSecret(newAgentToken().secret),
      wrap,
      agentWrapId(id)
    )
  );
  // Bound to its connection: neither under another agent id nor as a
  // passkey wrap (a credential hash as the binding) does it open.
  const kek = await kekFromAgentSecret(secret);
  await assert.rejects(unwrapForPasskey(kek, wrap, agentWrapId(newAgentToken().id)));
  await assert.rejects(unwrapForPasskey(kek, wrap, id));
  await assert.rejects(unwrapForPasskey(kek, wrap, await credentialHash(id)));
  // The secret as a PRF output derives a different key: a link's secret is no
  // passkey, and a passkey's PRF output is no link.
  await assert.rejects(unwrapForPasskey(await kekFromPrf(secret), wrap, agentWrapId(id)));
});

test('every seal uses a fresh IV', async () => {
  const key = await importDataKey(newDataKeyBytes());
  const id = newEntryId();
  const a = await seal(key, 'same', entryAad(id));
  const b = await seal(key, 'same', entryAad(id));
  assert.notEqual(a.iv, b.iv);
  assert.notEqual(a.ct, b.ct);
});

test('the imported data key cannot be exported', async () => {
  const key = await importDataKey(newDataKeyBytes());
  assert.equal(key.extractable, false);
  await assert.rejects(crypto.subtle.exportKey('raw', key));
});

test('the manage proof is HKDF of the data key alone; the server keeps only its SHA-256', async () => {
  const raw = newDataKeyBytes();
  const proof = await manageProof(raw);
  const expected = hkdfSync('sha256', raw, new Uint8Array(32), 'diary/manage/v1', 32);
  assert.equal(proof, b64u(new Uint8Array(expected)));
  assert.notEqual(proof, b64u(raw));
  assert.notEqual(await manageProof(newDataKeyBytes()), proof);
  assert.equal(
    await manageProofHash(proof),
    createHash('sha256').update(fromB64u(proof)).digest('base64url')
  );
});
