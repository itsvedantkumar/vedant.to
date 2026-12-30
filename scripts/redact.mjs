#!/usr/bin/env node
// Seals one redacted line: the words on stdin, the sealed line on stdout, ready
// for `{% redacted line="…" /%}` in a content file or `<Redacted line="…" />`
// in a page (docs/ops.md, "Redacted lines"). It needs no password and no key.
//
//   node scripts/redact.mjs < words.txt
//
// The words never go in an argument: arguments end up in shell history.
import { text } from 'node:stream/consumers';
import { sealLine } from '../lib/redact-line.mjs';

if (process.argv.length > 2) {
  console.error('usage: node scripts/redact.mjs < words.txt (it takes no arguments)');
  process.exit(1);
}
try {
  console.log(await sealLine(await text(process.stdin)));
} catch (err) {
  console.error(`${err.message}; usage: node scripts/redact.mjs < words.txt`);
  process.exit(1);
}
