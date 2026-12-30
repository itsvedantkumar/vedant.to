// SERVER ONLY. The private key that opens every redacted line, itself locked
// under the reader's password.
//
// The sealed lines are public: they sit in the pages and in the repo. The key
// that opens them exists only in the REDACT_KEY env var, encrypted under the
// password, and app/api/redact/route.ts unlocks it only when the password
// derives the right key. A reader never sees that ciphertext, so there is
// nothing to brute force offline, which turns "how strong is the password" into
// "how many guesses does the rate limiter allow" (a few per IP, a few dozen
// globally).
//
// KDF is scrypt (memory-hard, ships in node:crypto, so no dependency): 128 MiB
// per guess makes GPU/ASIC guessing expensive even if REDACT_KEY leaked.
// Cipher is AES-256-GCM; the auth tag rejects a wrong password outright, so
// there is no partial plaintext and no oracle beyond pass/fail.
import { randomBytes, scrypt, createCipheriv, createDecipheriv } from 'node:crypto';
import { z } from 'zod';

const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;

const base64Of = (fits: (bytes: number) => boolean) =>
  z.base64().refine((text) => fits(Buffer.from(text, 'base64').length));

const wrappedKeySchema = z.object({
  salt: base64Of((n) => n === SALT_BYTES),
  iv: base64Of((n) => n === IV_BYTES),
  /** ciphertext + GCM tag */
  data: base64Of((n) => n > TAG_BYTES),
});
/** The shape of the REDACT_KEY env var, every value base64. */
export type WrappedKey = z.output<typeof wrappedKeySchema>;

// N=2^17, r=8, p=1 → 128 MiB, ~150 ms on a laptop core. maxmem must exceed
// 128 * N * r bytes or node refuses.
const SCRYPT = { N: 1 << 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 } as const;

function deriveKey(password: string, salt: Buffer): Promise<Buffer> {
  // util.promisify drops the options overload, so wrap the callback by hand.
  return new Promise((resolve, reject) => {
    scrypt(password.normalize('NFKC'), salt, 32, SCRYPT, (err, key) =>
      err ? reject(err) : resolve(key)
    );
  });
}

export async function wrapRedactKey(
  privateJwk: JsonWebKey,
  password: string
): Promise<WrappedKey> {
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', await deriveKey(password, salt), iv);
  const data = Buffer.concat([
    cipher.update(JSON.stringify(privateJwk), 'utf8'),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  return {
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    data: data.toString('base64'),
  };
}

/** Resolves to the private key, or null when the password is wrong. */
export async function unwrapRedactKey(
  wrapped: WrappedKey,
  password: string
): Promise<JsonWebKey | null> {
  const key = await deriveKey(password, Buffer.from(wrapped.salt, 'base64'));
  const data = Buffer.from(wrapped.data, 'base64');
  const decipher = createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(wrapped.iv, 'base64')
  );
  decipher.setAuthTag(data.subarray(-TAG_BYTES));
  try {
    const plain = Buffer.concat([
      decipher.update(data.subarray(0, -TAG_BYTES)),
      decipher.final(),
    ]);
    return JSON.parse(plain.toString('utf8')) as JsonWebKey;
  } catch {
    return null;
  }
}

/** A REDACT_KEY value, or null when it is unset or malformed. */
export function parseWrappedKey(raw: string | undefined): WrappedKey | null {
  if (!raw) return null;
  try {
    return wrappedKeySchema.safeParse(JSON.parse(raw)).data ?? null;
  } catch {
    return null;
  }
}
