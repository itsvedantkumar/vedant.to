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
// Run it with DIARY_MIRROR_ENDPOINT, _REGION and _BUCKET in the environment
// and DIARY_MIRROR_KEY_ID / _APPLICATION_KEY set from your secret store to the
// read-only key (its names are in docs/diary.md). <dest-dir> must be absent or
// empty; dirs are made 0700 and files 0600. Prints the export key and counts;
// exits 1 when an object is missing, 2 on bad usage or an --entry with no
// files in the export.
//
// The bucket keeps every version, and the site's add-only key can overwrite or
// hide a key but never remove a version. So the newest export is found among
// every version, hidden ones too, and one dated after today (UTC) is ignored.
// A diary's recovery record is written once and never changes, so an export
// is this diary's only when it holds the same one as the first export ever
// copied to the bucket (by the store's own upload time): any other version is
// passed over for the next newest, named on stderr, and makes the exit code 1.
// A file is written once by the mirror under an id nobody could guess before,
// so its first version is the true one; the export's latest version is taken.
// A key with more than one version, or hidden, is named on stderr, still
// pulled, and makes the exit code 1.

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
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { GetObjectCommand, ListObjectVersionsCommand } from '@aws-sdk/client-s3';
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

/**
 * @typedef {{ key: string, versions: number, hidden: boolean, took: 'first' | 'latest' }} Unusual
 *   a key with more than one version (delete markers counted) or hidden
 */

/** @typedef {{ Key?: string, VersionId?: string, IsLatest?: boolean, LastModified?: Date }} Version */

/** @param {Storage} storage @param {string} key @param {string} versionId */
async function getBytes(storage, key, versionId) {
  const res = await storage.client.send(
    new GetObjectCommand({ Bucket: storage.bucket, Key: key, VersionId: versionId })
  );
  if (!res.Body) throw new Refusal(`${key} came back empty`, 1);
  return res.Body.transformToByteArray();
}

/**
 * Every version and delete marker under `prefix`, following pagination; each
 * key's versions newest first, as S3 lists them.
 * @param {Storage} storage @param {string} prefix
 */
async function listVersions(storage, prefix) {
  /** @type {Version[]} */
  const versions = [];
  /** @type {Version[]} */
  const markers = [];
  /** @type {string | undefined} */
  let keyMarker;
  /** @type {string | undefined} */
  let versionIdMarker;
  for (;;) {
    const page = await storage.client.send(
      new ListObjectVersionsCommand({
        Bucket: storage.bucket,
        Prefix: prefix,
        KeyMarker: keyMarker,
        VersionIdMarker: versionIdMarker,
      })
    );
    versions.push(...(page.Versions ?? []));
    markers.push(...(page.DeleteMarkers ?? []));
    if (!page.IsTruncated) return { versions, markers };
    keyMarker = page.NextKeyMarker;
    versionIdMarker = page.NextVersionIdMarker;
  }
}

/**
 * `key`, of which the version `took` is pulled, when it has more than one
 * version or is hidden; else null.
 * @param {{ versions: Version[], markers: Version[] }} listed
 * @param {string} key @param {'first' | 'latest'} took
 * @returns {Unusual | null}
 */
function unusualKey({ versions, markers }, key, took) {
  const own = markers.filter((m) => m.Key === key);
  const count = versions.filter((v) => v.Key === key).length + own.length;
  const hidden = own.some((m) => m.IsLatest);
  return count > 1 || hidden ? { key, versions: count, hidden, took } : null;
}

/** @param {Uint8Array} bytes @returns {any} the JSON in `bytes`, or null when it is none */
function readJson(bytes) {
  try {
    return JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch {
    return null;
  }
}

/**
 * The newest version of an export of this diary: of the night `date`, or of
 * the newest night up to `today` that has one, hidden ones included.
 * `passedOver` names the keys with a version that is not of this diary.
 * @param {Storage} storage @param {string} today @param {string} [date] YYYY-MM-DD (UTC)
 */
async function findExport(storage, today, date) {
  const listed = await listVersions(storage, EXPORT_PREFIX);
  const versions = listed.versions.flatMap(({ Key, VersionId, LastModified }) =>
    Key && EXPORT_KEY.test(Key) && VersionId
      ? [{ key: Key, versionId: VersionId, at: LastModified?.getTime() ?? 0 }]
      : []
  );
  const last = `${EXPORT_PREFIX}${date ?? today}.json`;
  const asked = versions
    .filter(({ key }) => (date ? key === last : key <= last))
    // Newest night first; a night's versions stay newest first, as listed.
    .sort((x, y) => (x.key === y.key ? 0 : x.key < y.key ? 1 : -1));
  if (asked.length === 0) {
    throw new Refusal(
      date ? `no export ${last} in the bucket` : 'no export in the bucket',
      1
    );
  }
  let recovery = null;
  for (const { key, versionId } of versions.toSorted((x, y) => x.at - y.at)) {
    recovery = readJson(await getBytes(storage, key, versionId))?.recovery ?? null;
    if (recovery) break;
  }
  /** @type {Set<string>} */
  const passedOver = new Set();
  for (const { key, versionId } of recovery ? asked : []) {
    const bytes = await getBytes(storage, key, versionId);
    const exportObj = readJson(bytes);
    if (isDeepStrictEqual(exportObj?.recovery, recovery)) {
      const unusual = unusualKey(listed, key, 'latest');
      return { key, bytes, exportObj, unusual, passedOver: [...passedOver] };
    }
    passedOver.add(key);
  }
  throw new Refusal(`no export of this diary${date ? ` in ${last}` : ''}`, 1);
}

/** @param {string} dir */
function makeDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

/**
 * @param {Storage} storage the mirror bucket, read with the read-only key
 * @param {string} dest absent or empty dir the files go to
 * @param {{ today: string, date?: string, entries?: string[] }} opts `today`
 *   is YYYY-MM-DD (UTC); a later export is not taken as the newest
 * @returns {Promise<{
 *   exportKey: string,
 *   pulled: number,
 *   wanted: number,
 *   missing: string[],
 *   unusual: Unusual[],
 *   passedOver: string[],
 * }>}
 *   `wanted` files belong to the entries asked for, `pulled` of them were
 *   written, `missing` names those with no version in the bucket, `unusual`
 *   the keys pulled that hold more than one version or are hidden,
 *   `passedOver` the export keys with a version that is not of this diary
 */
export async function pull(storage, dest, { today, date, entries }) {
  if (
    existsSync(dest) &&
    (!statSync(dest).isDirectory() || readdirSync(dest).length > 0)
  ) {
    throw new Refusal('the dest dir exists and is not an empty directory', 2);
  }
  const found = await findExport(storage, today, date);
  const { key: exportKey, bytes: exportBytes, exportObj, passedOver } = found;
  /** @type {Unusual[]} */
  const unusual = found.unusual ? [found.unusual] : [];

  const records = exportObj.photos;
  if (
    exportObj.v !== 2 ||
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
    const key = `diary/photos/${id}`;
    const listed = await listVersions(storage, key);
    // The prefix also matches longer keys.
    const first = listed.versions.findLast((v) => v.Key === key);
    if (!first?.VersionId) {
      missing.push(id);
      continue;
    }
    const odd = unusualKey(listed, key, 'first');
    if (odd) unusual.push(odd);
    const bytes = await getBytes(storage, key, first.VersionId);
    writeFileSync(join(photos, id), bytes, { mode: 0o600, flag: 'wx' });
    pulled++;
  }
  return { exportKey, pulled, wanted: ids.length, missing, unusual, passedOver };
}

/** The mirror bucket from the DIARY_MIRROR_* variables, or null. @returns {Storage | null} */
function storageFromEnv() {
  const env = diaryMirrorEnv();
  return env ? { client: mirrorClient(env), bucket: env.bucket } : null;
}

/**
 * @param {string[]} args
 * @param {() => Storage | null} [getStorage]
 * @param {string} [today] YYYY-MM-DD (UTC)
 * @returns {Promise<number>} exit code
 */
export async function main(
  args,
  getStorage = storageFromEnv,
  today = new Date().toISOString().slice(0, 10)
) {
  // An id may start with "-" (base64url), which parseArgs would read as an
  // option: an id-shaped word after --entry is joined to it.
  /** @type {string[]} */
  const joined = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--entry' && ID.test(args[i + 1] ?? '')) {
      joined.push(`--entry=${args[i + 1]}`);
      i++;
    } else {
      joined.push(args[i]);
    }
  }
  let parsed;
  try {
    parsed = parseArgs({
      args: joined,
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
    result = await pull(storage, resolve(destArg), { today, date, entries });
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
  for (const key of result.passedOver) {
    console.error(`${key}: has a version that is not of this diary: passed over`);
  }
  for (const { key, versions, hidden, took } of result.unusual) {
    console.error(
      `${key}: ${versions} versions, ${hidden ? 'hidden' : 'overwritten'}: pulled the ${took}`
    );
  }
  if (result.missing.length > 0) {
    console.error(`missing from the bucket: ${result.missing.join(', ')}`);
  }
  const odd = result.missing.length + result.unusual.length + result.passedOver.length;
  return odd > 0 ? 1 : 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
