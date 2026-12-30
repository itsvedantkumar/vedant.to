// The diary's cryptography (docs/diary.md), Web Crypto only, so the same code
// runs in the browser, in tests and in scripts/diary-recover.mjs. Plain ESM so
// those Node scripts can import it without a build step.
//
// Key hierarchy:
//   data key (32 random bytes, made once, in the browser)
//     ├─ wrapped per passkey under HKDF(PRF output)        → diary:keys[cid]
//     ├─ wrapped per agent connection under HKDF(secret)   → diary:agents[id]
//     ├─ wrapped to the recovery public key (ECDH-ES P-256) → diary:recovery
//     └─ HKDF → the manage proof; its SHA-256               → diary:manage
//   every entry: AES-256-GCM under the data key, bound to its id; every photo,
//   audio file and video part too, as raw `iv || ciphertext` bytes (the R2
//   object body), under a label that also names its kind (photoAad, audioAad,
//   videoAad).
//
// Every binary value is base64url without padding: Upstash serialises to
// JSON, where a Uint8Array would not survive (docs/auth.md, "landmine").

const enc = new TextEncoder();
const dec = new TextDecoder();
const subtle = () => globalThis.crypto.subtle;

/** @param {Uint8Array} bytes */
export function b64u(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * @param {string} text
 * @returns {Uint8Array<ArrayBuffer>}
 */
export function fromB64u(text) {
  const pad = text.length % 4 === 0 ? '' : '='.repeat(4 - (text.length % 4));
  const bin = atob(text.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** The fixed PRF input (`extensions.prf.eval.first`). Changing it loses every wrap. */
export const PRF_SALT = enc.encode('diary/prf/v1');

/** @param {number} n */
function randomBytes(n) {
  return globalThis.crypto.getRandomValues(new Uint8Array(n));
}

/**
 * What the server knows a passkey by: a hash of its credential id, so the
 * diary's records never repeat the id the CMS stores.
 * @param {string} credentialId base64url credential id
 */
export async function credentialHash(credentialId) {
  return b64u(new Uint8Array(await subtle().digest('SHA-256', enc.encode(credentialId))));
}

/**
 * The key-encryption key for one passkey, from its PRF output.
 * @param {BufferSource} prfOutput
 */
export async function kekFromPrf(prfOutput) {
  const base = await subtle().importKey('raw', prfOutput, 'HKDF', false, ['deriveKey']);
  return subtle().deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(32),
      info: enc.encode('diary/kek/v1'),
    },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export function newDataKeyBytes() {
  return randomBytes(32);
}

/**
 * The data key as a CryptoKey that cannot be exported again.
 * @param {Uint8Array<ArrayBuffer>} raw
 */
export function importDataKey(raw) {
  return subtle().importKey('raw', raw, { name: 'AES-GCM' }, false, [
    'encrypt',
    'decrypt',
  ]);
}

/**
 * @typedef {{ v: 1, iv: string, ct: string, at: number }} KeyWrap
 * @typedef {{ kid: string, epk: string, iv: string, ct: string }} SealedTo
 * @typedef {SealedTo & { v: 1, at: number }} RecoveryRecord
 * @typedef {{ iv: string, ct: string }} Sealed
 */

/**
 * @param {CryptoKey} key
 * @param {Uint8Array<ArrayBuffer>} plain
 * @param {string} aad
 * @returns {Promise<Sealed>}
 */
async function encrypt(key, plain, aad) {
  const iv = randomBytes(12);
  const ct = await subtle().encrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode(aad) },
    key,
    plain
  );
  return { iv: b64u(iv), ct: b64u(new Uint8Array(ct)) };
}

/**
 * @param {CryptoKey} key
 * @param {Sealed} sealed
 * @param {string} aad
 */
async function decrypt(key, sealed, aad) {
  const plain = await subtle().decrypt(
    { name: 'AES-GCM', iv: fromB64u(sealed.iv), additionalData: enc.encode(aad) },
    key,
    fromB64u(sealed.ct)
  );
  return new Uint8Array(plain);
}

/**
 * @param {CryptoKey} kek
 * @param {Uint8Array<ArrayBuffer>} raw data key
 * @param {string} cid credential hash the wrap is bound to
 * @returns {Promise<KeyWrap>}
 */
export async function wrapForPasskey(kek, raw, cid) {
  return { v: 1, ...(await encrypt(kek, raw, `diary/wrap/v1|${cid}`)), at: Date.now() };
}

/**
 * @param {CryptoKey} kek
 * @param {KeyWrap} wrap
 * @param {string} cid
 */
export function unwrapForPasskey(kek, wrap, cid) {
  return decrypt(kek, wrap, `diary/wrap/v1|${cid}`);
}

const P256 = { name: 'ECDH', namedCurve: 'P-256' };

/** @param {JsonWebKey} jwk */
async function publicPoint(jwk) {
  const pub = await subtle().importKey(
    'jwk',
    { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y },
    P256,
    true,
    []
  );
  return new Uint8Array(await subtle().exportKey('raw', pub));
}

/**
 * Names a recovery key without revealing it: the first 16 characters of the
 * SHA-256 of its public point.
 * @param {JsonWebKey} publicJwk
 */
export async function recoveryKeyId(publicJwk) {
  const point = await publicPoint(publicJwk);
  return b64u(new Uint8Array(await subtle().digest('SHA-256', point))).slice(0, 16);
}

/**
 * @param {ArrayBuffer} shared
 * @param {Uint8Array<ArrayBuffer>} epk raw ephemeral public point
 * @param {string} label
 */
async function sealingKek(shared, epk, label) {
  const base = await subtle().importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  return subtle().deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: epk, info: enc.encode(label) },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * Seals bytes to a public key: ECDH with a fresh ephemeral key, HKDF-SHA256
 * salted with the ephemeral point, AES-256-GCM. The label separates uses, so
 * nothing sealed for one can be opened as another; lib/redact-line.mjs seals
 * the site's redacted lines with it too.
 * @param {JsonWebKey} publicJwk
 * @param {Uint8Array<ArrayBuffer>} bytes
 * @param {string} label
 * @returns {Promise<SealedTo>}
 */
export async function sealTo(publicJwk, bytes, label) {
  const recipient = await subtle().importKey(
    'jwk',
    { kty: publicJwk.kty, crv: publicJwk.crv, x: publicJwk.x, y: publicJwk.y },
    P256,
    false,
    []
  );
  const eph = /** @type {CryptoKeyPair} */ (
    await subtle().generateKey(P256, true, ['deriveBits'])
  );
  const epk = new Uint8Array(await subtle().exportKey('raw', eph.publicKey));
  const shared = await subtle().deriveBits(
    { name: 'ECDH', public: recipient },
    eph.privateKey,
    256
  );
  const kid = await recoveryKeyId(publicJwk);
  const sealed = await encrypt(
    await sealingKek(shared, epk, label),
    bytes,
    `${label}|${kid}`
  );
  return { kid, epk: b64u(epk), ...sealed };
}

/**
 * Opens what sealTo made; rejects on another key, another label or any changed
 * character.
 * @param {JsonWebKey} privateJwk
 * @param {SealedTo} record
 * @param {string} label
 */
export async function openFrom(privateJwk, record, label) {
  const priv = await subtle().importKey('jwk', privateJwk, P256, false, ['deriveBits']);
  const epkBytes = fromB64u(record.epk);
  const epk = await subtle().importKey('raw', epkBytes, P256, false, []);
  const shared = await subtle().deriveBits({ name: 'ECDH', public: epk }, priv, 256);
  return decrypt(
    await sealingKek(shared, epkBytes, label),
    record,
    `${label}|${record.kid}`
  );
}

const RECOVERY_LABEL = 'diary/recovery/v1';

/**
 * Wraps the data key to the recovery public key.
 * @param {JsonWebKey} publicJwk
 * @param {Uint8Array<ArrayBuffer>} raw
 * @returns {Promise<RecoveryRecord>}
 */
export async function wrapForRecovery(publicJwk, raw) {
  return { v: 1, ...(await sealTo(publicJwk, raw, RECOVERY_LABEL)), at: Date.now() };
}

/**
 * @param {JsonWebKey} privateJwk
 * @param {RecoveryRecord} record
 */
export async function unwrapWithRecovery(privateJwk, record) {
  if ((await recoveryKeyId(privateJwk)) !== record.kid) {
    throw new Error('this recovery key does not match the diary');
  }
  return openFrom(privateJwk, record, RECOVERY_LABEL);
}

/** @returns {Promise<{ publicJwk: JsonWebKey, privateJwk: JsonWebKey }>} */
export async function generateRecoveryKeyPair() {
  const pair = /** @type {CryptoKeyPair} */ (
    await subtle().generateKey(P256, true, ['deriveBits'])
  );
  const { kty, crv, x, y, d } = await subtle().exportKey('jwk', pair.privateKey);
  return { publicJwk: { kty, crv, x, y }, privateJwk: { kty, crv, x, y, d } };
}

/** @param {string} id entry id */
export const entryAad = (id) => `diary/entry/v2|${id}`;

/**
 * An agent connection's token: `<id>.<secret>`, both base64url, 12 and 32
 * random bytes. The secret is the connection's key; the server keeps only its
 * hash and the data key wrapped under it.
 */
export function newAgentToken() {
  const id = b64u(randomBytes(12));
  const secret = randomBytes(32);
  return { id, secret, token: `${id}.${b64u(secret)}` };
}

/**
 * What the server stores to recognise a connection's secret.
 * @param {Uint8Array<ArrayBuffer>} secret
 */
export async function agentSecretHash(secret) {
  return b64u(new Uint8Array(await subtle().digest('SHA-256', secret)));
}

/**
 * The key-encryption key for one agent connection, from its secret.
 * @param {Uint8Array<ArrayBuffer>} secret
 */
export async function kekFromAgentSecret(secret) {
  const base = await subtle().importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  return subtle().deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(32),
      info: enc.encode('diary/agent-kek/v1'),
    },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/** The wrap binding for an agent connection; passkey cids never contain ':'. @param {string} id */
export const agentWrapId = (id) => `agent:${id}`;

/**
 * The header the open page sends its manage proof in, on every request that
 * changes who can open the diary or deletes from it (docs/diary.md, "Keys").
 */
export const DIARY_PROOF_HEADER = 'X-Diary-Proof';

/**
 * The manage proof: 32 bytes HKDF-derived from the data key under its own
 * label, so only someone holding the data key can make it, and it reveals
 * nothing about the key. Derived once per unlock, before the raw key is zeroed.
 * @param {Uint8Array<ArrayBuffer>} raw data key bytes
 * @returns {Promise<string>} base64url
 */
export async function manageProof(raw) {
  const base = await subtle().importKey('raw', raw, 'HKDF', false, ['deriveBits']);
  const bits = await subtle().deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(32),
      info: enc.encode('diary/manage/v1'),
    },
    base,
    256
  );
  return b64u(new Uint8Array(bits));
}

/**
 * What the server stores to check a manage proof: its SHA-256, so a database
 * copy holds nothing a request could replay.
 * @param {string} proof base64url
 */
export async function manageProofHash(proof) {
  return b64u(new Uint8Array(await subtle().digest('SHA-256', fromB64u(proof))));
}

/** A new entry's id: 12 random bytes, 16 base64url characters. */
export const newEntryId = () => b64u(randomBytes(12));

/**
 * @param {CryptoKey} key data key
 * @param {string} text
 * @param {string} aad entryAad(id)
 */
export function seal(key, text, aad) {
  return encrypt(key, enc.encode(text), aad);
}

/**
 * @param {CryptoKey} key
 * @param {Sealed} sealed
 * @param {string} aad
 */
export async function open(key, sealed, aad) {
  return dec.decode(await decrypt(key, sealed, aad));
}

/** @param {string} id photo id */
export const photoAad = (id) => `diary/photo/v1|${id}`;

/** @param {string} id audio file id */
export const audioAad = (id) => `diary/audio/v1|${id}`;

/** @param {string} id video part id */
export const videoAad = (id) => `diary/video/v1|${id}`;

/**
 * A photo's stored body: raw `iv(12) || ciphertext+tag`, not base64, since it
 * lives in R2 rather than in Redis's JSON.
 * @param {CryptoKey} key data key
 * @param {Uint8Array<ArrayBuffer>} plain image bytes
 * @param {string} aad photoAad(id)
 */
export async function sealBytes(key, plain, aad) {
  const iv = randomBytes(12);
  const ct = await subtle().encrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode(aad) },
    key,
    plain
  );
  const out = new Uint8Array(12 + ct.byteLength);
  out.set(iv);
  out.set(new Uint8Array(ct), 12);
  return out;
}

/**
 * Opens what sealBytes made; rejects on a wrong key, id or any changed byte.
 * @param {CryptoKey} key data key
 * @param {Uint8Array<ArrayBuffer>} body `iv || ciphertext+tag`
 * @param {string} aad photoAad(id)
 */
export async function openBytes(key, body, aad) {
  const plain = await subtle().decrypt(
    { name: 'AES-GCM', iv: body.subarray(0, 12), additionalData: enc.encode(aad) },
    key,
    body.subarray(12)
  );
  return new Uint8Array(plain);
}
