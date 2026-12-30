// A redacted line as it sits in a page or a content file: `r1.<epk>.<iv>.<ct>`,
// the words sealed to the site's public key (docs/ops.md, "Redacted lines").
// Anyone can seal a line; only the server, once the password has opened its
// private key, can read one. The repo is public, so these strings are too.
//
// Plain ESM on Web Crypto, because it runs in the CMS in the browser
// (lib/cms-redacted.mjs), in scripts/redact.mjs and in app/api/redact.
import { b64u, fromB64u, openFrom, recoveryKeyId, sealTo } from './diary/crypto.mjs';
import { REDACT_PUBLIC_KEY } from './redact-public-key.mjs';

/** The longest text one line holds, in characters. */
export const LINE_TEXT_MAX = 4000;

const LABEL = 'redact/line/v1';

/**
 * A sealed line: the ephemeral point (65 bytes), the IV (12) and the
 * ciphertext with its 16-byte tag, for 1 to 12,000 bytes of UTF-8.
 */
export const LINE_PATTERN =
  /^r1\.[A-Za-z0-9_-]{87}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{23,16022}$/;

/** The text as it is sealed: unix line ends, nothing around it. @param {string} text */
export const lineText = (text) => text.replace(/\r\n?/g, '\n').trim();

/**
 * @param {string} text
 * @param {JsonWebKey} [publicJwk]
 * @returns {Promise<string>}
 */
export async function sealLine(text, publicJwk = REDACT_PUBLIC_KEY) {
  const clean = lineText(text);
  if (!clean) throw new Error('a redacted line needs some text');
  if (clean.length > LINE_TEXT_MAX) {
    throw new Error(`a redacted line holds at most ${LINE_TEXT_MAX} characters`);
  }
  const sealed = await sealTo(publicJwk, new TextEncoder().encode(clean), LABEL);
  return `r1.${sealed.epk}.${sealed.iv}.${sealed.ct}`;
}

/**
 * The words of a line, or null for anything this key cannot open.
 * @param {JsonWebKey} privateJwk
 * @param {string} line
 * @returns {Promise<string | null>}
 */
export async function openLine(privateJwk, line) {
  if (!LINE_PATTERN.test(line)) return null;
  const [, epk, iv, ct] = line.split('.');
  try {
    const kid = await recoveryKeyId(privateJwk);
    const bytes = await openFrom(privateJwk, { kid, epk, iv, ct }, LABEL);
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}
