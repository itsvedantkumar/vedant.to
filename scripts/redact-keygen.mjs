#!/usr/bin/env node
// Makes the key pair of the redacted lines (docs/ops.md, "Redacted lines").
//
//   node scripts/redact-keygen.mjs           needs REDACT_PASSWORD; writes the
//                                            public half to
//                                            lib/redact-public-key.mjs and prints
//                                            ONLY the REDACT_KEY value: the private
//                                            half, locked under the password
//   node scripts/redact-keygen.mjs --rewrap  changes the password: needs
//                                            REDACT_KEY, REDACT_PASSWORD and
//                                            REDACT_NEW_PASSWORD; prints the new
//                                            REDACT_KEY. The lines stay as they are.
//
// Set the inputs of both from your secret store and send the output back into
// it, so no password and no key reaches a terminal or a log. A new pair cannot
// open the lines already on the site, hence the refusal below.
import { existsSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { generateRecoveryKeyPair } from '../lib/diary/crypto.mjs';
import { parseWrappedKey, unwrapRedactKey, wrapRedactKey } from '../lib/redact.ts';

const PUBLIC_MODULE = fileURLToPath(
  new URL('../lib/redact-public-key.mjs', import.meta.url)
);

/** @param {string} message */
function refuse(message) {
  console.error(message);
  return 1;
}

async function rewrap() {
  const { REDACT_KEY, REDACT_PASSWORD, REDACT_NEW_PASSWORD } = process.env;
  const wrapped = parseWrappedKey(REDACT_KEY);
  if (!wrapped) return refuse('REDACT_KEY is not set, or not a key this script made');
  if (!REDACT_PASSWORD || !REDACT_NEW_PASSWORD) {
    return refuse('REDACT_PASSWORD and REDACT_NEW_PASSWORD must both be set');
  }
  const privateJwk = await unwrapRedactKey(wrapped, REDACT_PASSWORD);
  if (!privateJwk) return refuse('REDACT_PASSWORD does not open REDACT_KEY');
  process.stdout.write(
    JSON.stringify(await wrapRedactKey(privateJwk, REDACT_NEW_PASSWORD))
  );
  return 0;
}

/** @param {boolean} force */
async function generate(force) {
  const password = process.env.REDACT_PASSWORD;
  if (!password) return refuse('REDACT_PASSWORD is not set');
  if (existsSync(PUBLIC_MODULE) && !force) {
    return refuse(
      `${PUBLIC_MODULE} exists. A new key cannot open the lines already on the site; pass --force only when there are none to keep.`
    );
  }
  const { publicJwk, privateJwk } = await generateRecoveryKeyPair();
  const wrapped = await wrapRedactKey(privateJwk, password);
  const { kty, crv, x, y } = publicJwk;
  writeFileSync(
    PUBLIC_MODULE,
    `// Public half of the redacted lines' key, written by scripts/redact-keygen.mjs.
// It can only seal a line. The private half lives in REDACT_KEY (docs/ops.md).
export const REDACT_PUBLIC_KEY = {
  kty: '${kty}',
  crv: '${crv}',
  x: '${x}',
  y: '${y}',
};
`
  );
  process.stdout.write(JSON.stringify(wrapped));
  return 0;
}

const args = process.argv.slice(2);
process.exitCode = args.includes('--rewrap')
  ? await rewrap()
  : await generate(args.includes('--force'));
