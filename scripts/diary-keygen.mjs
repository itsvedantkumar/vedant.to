#!/usr/bin/env node
// Makes the diary's recovery key pair (docs/diary.md, "Recovery").
//
//   node scripts/diary-keygen.mjs            writes the public half to
//                                            lib/diary/recovery-public-key.mjs and
//                                            prints ONLY the private JWK on stdout
//   node scripts/diary-keygen.mjs --check    reads DIARY_RECOVERY_PRIVATE_KEY and
//                                            prints `match` if it is the private
//                                            half of the committed public key
//
// Run the first form only through the secrets catalog, so the private key goes
// straight into the Keychain and never reaches a terminal, a file or a log:
//   secrets store … fromCommand ["node","scripts/diary-keygen.mjs"]
// A new pair cannot open an existing diary: the diary key is wrapped to the
// public key once, when the diary is first unlocked. Hence the refusal below.

import { existsSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { generateRecoveryKeyPair, recoveryKeyId } from '../lib/diary/crypto.mjs';

const PUBLIC_MODULE = fileURLToPath(
  new URL('../lib/diary/recovery-public-key.mjs', import.meta.url)
);

async function check() {
  const raw = process.env.DIARY_RECOVERY_PRIVATE_KEY;
  if (!raw) {
    console.error('DIARY_RECOVERY_PRIVATE_KEY is not set');
    return 1;
  }
  // Dynamic: the generate path runs before this module exists.
  const { RECOVERY_PUBLIC_KEY } = await import('../lib/diary/recovery-public-key.mjs');
  const ok =
    (await recoveryKeyId(JSON.parse(raw))) === (await recoveryKeyId(RECOVERY_PUBLIC_KEY));
  console.log(ok ? 'match' : 'mismatch');
  return ok ? 0 : 1;
}

async function generate(force) {
  if (existsSync(PUBLIC_MODULE) && !force) {
    console.error(
      `${PUBLIC_MODULE} exists. A new key cannot open the existing diary; pass --force only for a new diary.`
    );
    return 1;
  }
  const { publicJwk, privateJwk } = await generateRecoveryKeyPair();
  writeFileSync(
    PUBLIC_MODULE,
    `// Public half of the diary recovery key, written by scripts/diary-keygen.mjs.
// The private half lives only in the secrets catalog (docs/diary.md).
// kid ${await recoveryKeyId(publicJwk)}
export const RECOVERY_PUBLIC_KEY = ${JSON.stringify(publicJwk, null, 2)};
`
  );
  process.stdout.write(JSON.stringify(privateJwk));
  return 0;
}

const args = process.argv.slice(2);
process.exit(
  args.includes('--check') ? await check() : await generate(args.includes('--force'))
);
