#!/usr/bin/env node
// Opens the diary without a passkey (docs/diary.md, "Recovery"): decrypts a
// backup (export v2) with the recovery private key alone and writes one
// Markdown file per day, each entry under its time and "via" label.
//
//   node scripts/diary-recover.mjs <export.json> <out-dir> [--tz <IANA zone>]
//
// Days and times are in --tz, by default this machine's zone. Plain `node`
// (24.x, engines) strips the types of the lib/diary .ts modules it imports.
//
// Fetch a backup (the nightly ones live in R2_BACKUP_BUCKET_NAME), with
// CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID injected by `secrets run`:
//   npx --yes wrangler@4.169.1 r2 object get <backup bucket>/backups/diary-<date>.json \
//     --remote --file /tmp/diary.json
//
// Run it only through the secrets catalog, so the private key never reaches a
// terminal, a file or a log: `secrets run` with env
// DIARY_RECOVERY_PRIVATE_KEY mapped to the recovery key's catalog secret
// (named in docs/diary.md, "Recovery runbook"), argv
//   ["node","scripts/diary-recover.mjs","/tmp/diary.json","<out-dir outside any checkout>"]
//
// The repo is public, so the out dir must be outside it and outside any git
// checkout, and empty. Only counts are printed, never entry text.

import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  entryAad,
  importDataKey,
  open,
  unwrapWithRecovery,
} from '../lib/diary/crypto.mjs';
import { DAY_RE, dayIn, formatDay, formatTime, isTimeZone } from '../lib/diary/day.ts';
import { diaryEntryPlainSchema } from '../lib/diary/schema.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const USAGE =
  'usage: node scripts/diary-recover.mjs <export.json> <out-dir> [--tz <zone>]';

/**
 * @param {{
 *   v: number,
 *   recovery?: import('../lib/diary/crypto.mjs').RecoveryRecord | null,
 *   entries: { id: string, iv: string, ct: string, a: number }[],
 * }} exportObj
 * @param {JsonWebKey} privateJwk
 * @param {string} tz IANA zone the days and times are in
 * @returns {Promise<{ pages: { day: string, markdown: string }[], entries: number, failed: string[] }>}
 *   one page per day, oldest first, each the whole file's text; `entries`
 *   counts the entries opened, `failed` names the ids that would not open
 */
export async function recoverDiary(exportObj, privateJwk, tz) {
  if (exportObj.v !== 2) {
    throw new Error(
      `export version ${exportObj.v} is not supported; this script reads v2`
    );
  }
  if (!exportObj.recovery) throw new Error('the export has no recovery record');
  const raw = await unwrapWithRecovery(privateJwk, exportObj.recovery);
  let key;
  try {
    key = await importDataKey(raw);
  } finally {
    raw.fill(0);
  }

  const sorted = [...(exportObj.entries ?? [])].sort(
    (x, y) => x.a - y.a || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0)
  );
  /** @type {Map<string, string[]>} */
  const days = new Map();
  /** @type {string[]} */
  const failed = [];
  let entries = 0;
  for (const entry of sorted) {
    try {
      // The day becomes a file name, so it comes only from the instant.
      const day = dayIn(entry.a, tz);
      if (!DAY_RE.test(day)) throw new Error('not a day');
      const plain = diaryEntryPlainSchema.parse(
        JSON.parse(await open(key, entry, entryAad(entry.id)))
      );
      const section = `\n## ${formatTime(entry.a, tz)}\n\n${plain.text}\n\n_via ${plain.via}_\n`;
      days.set(day, [...(days.get(day) ?? []), section]);
      entries++;
    } catch {
      failed.push(String(entry.id));
    }
  }
  const pages = [...days.keys()].sort().map((day) => ({
    day,
    markdown: `# ${formatDay(day)}\n${(days.get(day) ?? []).join('')}`,
  }));
  return { pages, entries, failed };
}

/** The real path of p, even when its tail does not exist yet. @param {string} p */
function realResolve(p) {
  const abs = resolve(p);
  if (existsSync(abs)) return realpathSync(abs);
  const parent = dirname(abs);
  return parent === abs ? abs : join(realResolve(parent), basename(abs));
}

/** @param {string} child @param {string} parent */
function isInside(child, parent) {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** Why the out dir is refused, or null when plaintext may go there. @param {string} out */
function refusal(out) {
  const roots = [realResolve(ROOT)];
  const git = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  if (git.status === 0 && git.stdout.trim()) roots.push(realResolve(git.stdout.trim()));
  if (roots.some((root) => isInside(out, root))) {
    return 'the out dir is inside a git checkout; choose one outside it';
  }
  if (existsSync(out) && (!statSync(out).isDirectory() || readdirSync(out).length > 0)) {
    return 'the out dir exists and is not an empty directory';
  }
  return null;
}

/** @param {string[]} args @returns {Promise<number>} exit code */
async function main(args) {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      options: { tz: { type: 'string' } },
      allowPositionals: true,
    });
  } catch {
    console.error(USAGE);
    return 2;
  }
  const [exportPath, outArg] = parsed.positionals;
  if (!exportPath || !outArg || parsed.positionals.length > 2) {
    console.error(USAGE);
    return 2;
  }
  const tz = parsed.values.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (!isTimeZone(tz)) {
    console.error(`refused: ${tz} is not a time zone this runtime knows`);
    return 2;
  }
  const rawKey = process.env.DIARY_RECOVERY_PRIVATE_KEY;
  if (!rawKey) {
    console.error('DIARY_RECOVERY_PRIVATE_KEY is not set');
    return 1;
  }
  const out = realResolve(outArg);
  const refused = refusal(out);
  if (refused) {
    console.error(`refused: ${refused}`);
    return 2;
  }

  let result;
  try {
    result = await recoverDiary(
      JSON.parse(readFileSync(exportPath, 'utf8')),
      JSON.parse(rawKey),
      tz
    );
  } catch (err) {
    console.error(`cannot recover: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  mkdirSync(out, { recursive: true, mode: 0o700 });
  chmodSync(out, 0o700);
  for (const { day, markdown } of result.pages) {
    writeFileSync(join(out, `${day}.md`), markdown, { mode: 0o600, flag: 'wx' });
  }
  console.log(
    `recovered ${result.entries} entries in ${result.pages.length} days to ${out}`
  );
  if (result.failed.length > 0) {
    console.error(`${result.failed.length} entries failed: ${result.failed.join(', ')}`);
    return 1;
  }
  return 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
