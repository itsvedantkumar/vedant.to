#!/usr/bin/env node
// Brings the diary back from its second copy on Backblaze B2 (docs/diary.md,
// "Recovery runbook"): the newest nightly export, or that of --date, to
// <dest-dir>/diary.json, and the object of every file that belongs to an
// entry in it (live or deleted), or only to the --entry ids given, to
// <dest-dir>/photos/<id>. Everything stays encrypted; open it with
//   node scripts/diary-recover.mjs <dest-dir>/diary.json <out-dir> --photos <dest-dir>/photos
//
//   node scripts/diary-mirror-pull.mjs <dest-dir> [--date YYYY-MM-DD] [--entry <entry id>]...
//
// Run it through the secrets catalog with DIARY_MIRROR_ENDPOINT, _REGION and
// _BUCKET set and DIARY_MIRROR_KEY_ID / _APPLICATION_KEY mapped to the
// read-only key (vedant-to-diary-mirror-read-key-id and -read-application-key
// in the catalog; docs/diary.md names them). <dest-dir> must be absent or
// empty; dirs are made 0700 and files 0600. Prints the export key and counts;
// exits 1 when an object is missing, 2 on bad usage or an --entry with no
// files in the export.

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { GetObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { diaryMirrorEnv } from '../lib/env.ts';
import { mirrorClient } from '../lib/mirror-client.mjs';

const USAGE =
  'usage: node scripts/diary-mirror-pull.mjs <dest-dir> [--date YYYY-MM-DD] [--entry <entry id>]...';

const EXPORT_PREFIX = 'backups/diary-';
const EXPORT_KEY = /^backups\/diary-\d{4}-\d{2}-\d{2}\.json$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** Entry and file ids: 16 base64url characters (lib/diary/schema.ts). */
const ID = /^[A-Za-z0-9_-]{16}$/;

/** @typedef {{ client: import('@aws-sdk/client-s3').S3Client, bucket: string }} Storage */

/** A refusal with the exit code it ends the run with. */
class Refusal extends Error {
  /** @param {string} message @param {number} code */
  constructor(message, code) {
    super(message);
    this.name = 'Refusal';
    this.code = code;
  }
}

/** @param {Storage} storage @param {string} key */
async function getBytes(storage, key) {
  const res = await storage.client.send(
    new GetObjectCommand({ Bucket: storage.bucket, Key: key })
  );
  if (!res.Body) throw new Refusal(`${key} came back empty`, 1);
  return res.Body.transformToByteArray();
}

/** The key of the newest export in the bucket, or null. @param {Storage} storage */
async function newestExport(storage) {
  /** @type {string | null} */
  let newest = null;
  /** @type {string | undefined} */
  let token;
  do {
    const page = await storage.client.send(
      new ListObjectsV2Command({
        Bucket: storage.bucket,
        Prefix: EXPORT_PREFIX,
        ContinuationToken: token,
      })
    );
    for (const { Key } of page.Contents ?? []) {
      if (Key && EXPORT_KEY.test(Key) && (newest === null || Key > newest)) newest = Key;
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return newest;
}

/** @param {string} dir */
function makeDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

/**
 * @param {Storage} storage the mirror bucket, read with the read-only key
 * @param {string} dest absent or empty dir the files go to
 * @param {{ date?: string, entries?: string[] }} opts
 * @returns {Promise<{ exportKey: string, pulled: number, wanted: number, missing: string[] }>}
 *   `wanted` files belong to the entries asked for, `pulled` of them were
 *   written, `missing` names those with no object in the bucket
 */
export async function pull(storage, dest, { date, entries }) {
  if (
    existsSync(dest) &&
    (!statSync(dest).isDirectory() || readdirSync(dest).length > 0)
  ) {
    throw new Refusal('the dest dir exists and is not an empty directory', 2);
  }
  const exportKey = date ? `${EXPORT_PREFIX}${date}.json` : await newestExport(storage);
  if (!exportKey) throw new Refusal('no export in the bucket', 1);
  let exportBytes;
  try {
    exportBytes = await getBytes(storage, exportKey);
  } catch (err) {
    if (err instanceof Error && err.name === 'NoSuchKey') {
      throw new Refusal(`no export ${exportKey} in the bucket`, 1);
    }
    throw err;
  }

  /** @type {any} */
  let exportObj;
  try {
    exportObj = JSON.parse(Buffer.from(exportBytes).toString('utf8'));
  } catch {
    throw new Refusal(`${exportKey} is not JSON`, 1);
  }
  const records = exportObj?.photos;
  if (
    exportObj?.v !== 2 ||
    !Array.isArray(records) ||
    // The ids become file names.
    !records.every(
      (r) =>
        typeof r?.id === 'string' &&
        ID.test(r.id) &&
        (r.e === null || typeof r.e === 'string')
    )
  ) {
    throw new Refusal(`${exportKey} is not a v2 diary export`, 1);
  }
  /** @type {string[]} */
  const ids = records
    .filter((r) => r.e !== null && (!entries || entries.includes(r.e)))
    .map((r) => r.id);
  for (const entry of entries ?? []) {
    if (!records.some((r) => r.e === entry)) {
      throw new Refusal(`entry ${entry} has no files in ${exportKey}`, 2);
    }
  }

  makeDir(dest);
  writeFileSync(join(dest, 'diary.json'), exportBytes, { mode: 0o600, flag: 'wx' });
  const photos = join(dest, 'photos');
  makeDir(photos);
  /** @type {string[]} */
  const missing = [];
  let pulled = 0;
  for (const id of ids) {
    let bytes;
    try {
      bytes = await getBytes(storage, `diary/photos/${id}`);
    } catch (err) {
      if (!(err instanceof Error && err.name === 'NoSuchKey')) throw err;
      missing.push(id);
      continue;
    }
    writeFileSync(join(photos, id), bytes, { mode: 0o600, flag: 'wx' });
    pulled++;
  }
  return { exportKey, pulled, wanted: ids.length, missing };
}

/** The mirror bucket from the DIARY_MIRROR_* variables, or null. @returns {Storage | null} */
function storageFromEnv() {
  const env = diaryMirrorEnv();
  return env ? { client: mirrorClient(env), bucket: env.bucket } : null;
}

/**
 * @param {string[]} args
 * @param {() => Storage | null} [getStorage]
 * @returns {Promise<number>} exit code
 */
export async function main(args, getStorage = storageFromEnv) {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      options: { date: { type: 'string' }, entry: { type: 'string', multiple: true } },
      allowPositionals: true,
    });
  } catch {
    console.error(USAGE);
    return 2;
  }
  const [destArg] = parsed.positionals;
  const { date, entry: entries } = parsed.values;
  if (!destArg || parsed.positionals.length > 1) {
    console.error(USAGE);
    return 2;
  }
  if (date !== undefined && !DATE.test(date)) {
    console.error('refused: --date is YYYY-MM-DD');
    return 2;
  }
  if (entries?.some((id) => !ID.test(id))) {
    console.error('refused: an entry id is 16 letters, digits, "-" or "_"');
    return 2;
  }
  let storage;
  try {
    storage = getStorage();
  } catch (err) {
    console.error(
      err instanceof Error ? err.message : 'the mirror variables are malformed'
    );
    return 1;
  }
  if (!storage) {
    console.error(
      'set DIARY_MIRROR_ENDPOINT, _REGION, _BUCKET, _KEY_ID and _APPLICATION_KEY (the read-only key)'
    );
    return 1;
  }

  let result;
  try {
    result = await pull(storage, resolve(destArg), { date, entries });
  } catch (err) {
    if (err instanceof Refusal) {
      console.error(`${err.code === 2 ? 'refused' : 'cannot pull'}: ${err.message}`);
      return err.code;
    }
    // A store error is named, never quoted.
    console.error(`cannot pull: ${err instanceof Error ? err.name : 'unknown error'}`);
    return 1;
  }
  console.log(
    `pulled ${result.exportKey} and ${result.pulled} of ${result.wanted} files`
  );
  if (result.missing.length > 0) {
    console.error(`missing from the bucket: ${result.missing.join(', ')}`);
    return 1;
  }
  return 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
