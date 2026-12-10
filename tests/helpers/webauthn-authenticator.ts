// A software authenticator (node:crypto, ES256) that produces the attestation
// ('none') and assertion payloads a browser would, for one relying party, so
// @simplewebauthn/server verifies real signatures, challenges, rpID hashes and
// counters. Nothing in the library is stubbed.
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
  type KeyObject,
} from 'node:crypto';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import type {
  AuthenticationResponseJSON,
  RegistrationResponseJSON,
} from '@simplewebauthn/server';

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;

export const b64u = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest();

export type Authenticator = {
  id: Uint8Array;
  privateKey: KeyObject;
  /** COSE_Key (EC2, ES256, P-256) as the attestation carries it. */
  cose: Uint8Array;
  /** Signature counter this device reports at registration. */
  counter: number;
};

/**
 * `rpId` goes into the authenticator data's rpID hash, `origin` into the
 * client data; an assertion for one relying party is what a browser on
 * `origin` would produce for a passkey scoped to `rpId`.
 */
export function softAuthenticator({ rpId, origin }: { rpId: string; origin: string }) {
  function newAuthenticator(counter: number): Authenticator {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = publicKey.export({ format: 'jwk' });
    const coord = (v: string | undefined) =>
      new Uint8Array(Buffer.from(v ?? '', 'base64url'));
    const cose = isoCBOR.encode(
      new Map<number, number | Uint8Array>([
        [1, 2], // kty: EC2
        [3, -7], // alg: ES256
        [-1, 1], // crv: P-256
        [-2, coord(jwk.x)],
        [-3, coord(jwk.y)],
      ])
    );
    return { id: new Uint8Array(randomBytes(16)), privateKey, cose, counter };
  }

  function clientData(
    type: 'webauthn.create' | 'webauthn.get',
    challenge: string,
    from = origin
  ): Buffer {
    return Buffer.from(
      JSON.stringify({ type, challenge, origin: from, crossOrigin: false })
    );
  }

  function authData(flags: number, counter: number, attested?: Uint8Array): Buffer {
    const ctr = Buffer.alloc(4);
    ctr.writeUInt32BE(counter);
    return Buffer.concat([
      sha256(rpId),
      Buffer.from([flags]),
      ctr,
      attested ?? Buffer.alloc(0),
    ]);
  }

  /** What navigator.credentials.create() returns, attestation 'none'. */
  function attest(a: Authenticator, challenge: string): RegistrationResponseJSON {
    const idLen = Buffer.alloc(2);
    idLen.writeUInt16BE(a.id.length);
    const attested = Buffer.concat([Buffer.alloc(16), idLen, a.id, a.cose]); // zero AAGUID
    const attestationObject = isoCBOR.encode(
      new Map<string, string | Uint8Array | Map<string, never>>([
        ['fmt', 'none'],
        ['attStmt', new Map<string, never>()],
        [
          'authData',
          new Uint8Array(authData(FLAG_UP | FLAG_UV | FLAG_AT, a.counter, attested)),
        ],
      ])
    );
    return {
      id: b64u(a.id),
      rawId: b64u(a.id),
      response: {
        clientDataJSON: b64u(clientData('webauthn.create', challenge)),
        attestationObject: b64u(attestationObject),
        transports: ['internal'],
      },
      clientExtensionResults: {},
      type: 'public-key',
    };
  }

  /**
   * What navigator.credentials.get() returns, signed over `challenge` at
   * `counter`. `from` overrides the origin in the client data, as a page on
   * another origin of the same site would produce it.
   */
  function assertion(
    a: Authenticator,
    challenge: string,
    counter: number,
    from = origin
  ): AuthenticationResponseJSON {
    const data = authData(FLAG_UP | FLAG_UV, counter);
    const cdj = clientData('webauthn.get', challenge, from);
    // ES256, DER-encoded: what a platform authenticator emits.
    const signature = sign('sha256', Buffer.concat([data, sha256(cdj)]), a.privateKey);
    return {
      id: b64u(a.id),
      rawId: b64u(a.id),
      response: {
        clientDataJSON: b64u(cdj),
        authenticatorData: b64u(data),
        signature: b64u(signature),
      },
      clientExtensionResults: {},
      type: 'public-key',
    };
  }

  return { newAuthenticator, attest, assertion };
}
