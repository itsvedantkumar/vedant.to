#!/usr/bin/env node
// Opens the diary without a passkey (docs/diary.md, "Recovery"): decrypts a
// backup (export v2) with the recovery private key alone and writes one
// Markdown file per day, each entry under its time and "via" label, its
// video, audio files and photos written next to the day files and linked from
// their entry (in that order, as the page shows them).
//
//   node scripts/diary-recover.mjs <export.json> <out-dir> [--tz <IANA zone>]
//     [--photos <dir of photo, audio and video objects>]
//
// Days and times are in --tz, by default this machine's zone. Plain `node`
// (24.x, engines) strips the types of the lib/diary .ts modules it imports.
//
// Fetch a backup (the nightly ones live in R2_BACKUP_BUCKET_NAME), with
// CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in the environment:
//   npx --yes wrangler@4.169.1 r2 object get <backup bucket>/backups/diary-<date>.json \
//     --remote --file /tmp/diary.json
// Photos, audio files and video parts are separate objects in the same
// bucket, still encrypted, all under diary/photos/. For each `id` in the
// export's `photos` records (a record of an audio type is an audio file, one
// with `k: "v"` a part of a video), fetch it into one dir under its id:
//   npx --yes wrangler@4.169.1 r2 object get <backup bucket>/diary/photos/<id> \
//     --remote --file /tmp/diary-photos/<id>
// and pass that dir as --photos. A photo, audio file or video with an object
// absent from it is counted, not fatal; without --photos the entries still
// come back, each file noted by id (a video by its first part's). Audio comes
// back byte for byte as uploaded, and a video as recorded: its parts opened
// and joined in the order its entry lists them. A video's poster (its first
// frame, an ordinary photo object) is not written.
//
// Set DIARY_RECOVERY_PRIVATE_KEY from your secret store (its name is in
// docs/diary.md, "Recovery runbook"), never by typing it, so the private key
// never reaches a terminal, a file or a log:
//   node scripts/diary-recover.mjs /tmp/diary.json <out-dir outside any checkout>
//
// The repo is public, so the out dir must be outside it and outside any git
// checkout, and empty. Only counts and ids are printed, never entry text.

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
  audioAad,
  entryAad,
  importDataKey,
  open,
  openBytes,
  photoAad,
  unwrapWithRecovery,
  videoAad,
} from '../lib/diary/crypto.mjs';
import { DAY_RE, dayIn, formatDay, formatTime, isTimeZone } from '../lib/diary/day.ts';
import {
  DIARY_AUDIO_EXT,
  DIARY_VIDEO_EXT,
  diaryEntryPlainSchema,
} from '../lib/diary/schema.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Entry ids: 16 base64url characters. The export may hold anything else. */
const ID = /^[A-Za-z0-9_-]{16}$/;

const USAGE =
  'usage: node scripts/diary-recover.mjs <export.json> <out-dir> [--tz <zone>] [--photos <dir of photo, audio and video objects>]';

/** @type {Record<import('../lib/diary/schema.ts').DiaryPhotoType, string>} stored type → file extension */
const PHOTO_EXT = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/heic': 'heic',
  'image/heif': 'heif',
};

/**
 * @typedef {{
 *   read: (id: string) => Uint8Array<ArrayBuffer> | null,
 *   write: (file: string, bytes: Uint8Array) => void,
 * }} PhotoStore
 *   `read` gives a photo, audio file or video part's encrypted object, or null
 *   when it is not there; `write` saves a decrypted file under a file name
 *   next to the day files
 */

/** Each kind of file: the label its objects are sealed under, and its link. */
const KINDS = {
  photo: { aad: photoAad, link: (/** @type {string} */ file) => `![photo](${file})` },
  audio: { aad: audioAad, link: (/** @type {string} */ file) => `[audio](${file})` },
  video: { aad: videoAad, link: (/** @type {string} */ file) => `[video](${file})` },
};

/**
 * @param {{
 *   v: number,
 *   recovery?: import('../lib/diary/crypto.mjs').RecoveryRecord | null,
 *   entries: { id: string, iv: string, ct: string, a: number }[],
 * }} exportObj
 * @param {JsonWebKey} privateJwk
 * @param {string} tz IANA zone the days and times are in
 * @param {PhotoStore} [store] where the photos, audio files and videos come
 *   from and go; without it every one is counted as missing
 * @returns {Promise<{
 *   pages: { day: string, markdown: string }[],
 *   entries: number,
 *   failed: string[],
 *   photos: number,
 *   missingPhotos: number,
 *   failedPhotos: string[],
 *   audio: number,
 *   missingAudio: number,
 *   failedAudio: string[],
 *   videos: number,
 *   missingVideos: number,
 *   failedVideos: string[],
 * }>}
 *   one page per day, oldest first, each the whole file's text; `entries`
 *   counts the entries opened, `failed` names the ids that would not open
 *   (`invalid id` for one that has not the format of an id);
 *   `photos` counts the photos written, `missingPhotos` those with no object,
 *   `failedPhotos` names those whose object would not open; `audio`,
 *   `missingAudio` and `failedAudio` say the same of the audio files, and
 *   `videos`, `missingVideos` and `failedVideos` of the videos, each named by
 *   its first part's id and missing or failed when any one part is
 */
export async function recoverDiary(exportObj, privateJwk, tz, store) {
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
  const tally = {
    photo: { written: 0, missing: 0, /** @type {string[]} */ failed: [] },
    audio: { written: 0, missing: 0, /** @type {string[]} */ failed: [] },
    video: { written: 0, missing: 0, /** @type {string[]} */ failed: [] },
  };
  /**
   * Writes one photo, audio file or video and gives its line in the entry: a
   * link, or a note that it was not recovered. Every part is read before any
   * is opened, so a video with a part missing counts once, as missing.
   * @param {keyof typeof KINDS} kind
   * @param {string[]} ids the file's objects in order: one, or a video's parts
   * @param {string} ext
   */
  const recoverFile = async (kind, ids, ext) => {
    const [id] = ids;
    const note = `_${kind} ${id} not recovered_`;
    try {
      const bodies = store ? ids.map((part) => store.read(part)) : [];
      if (!store || bodies.some((body) => !body)) {
        tally[kind].missing++;
        return note;
      }
      const opened = [];
      for (const [i, body] of bodies.entries()) {
        opened.push(
          await openBytes(
            key,
            /** @type {Uint8Array<ArrayBuffer>} */ (body),
            KINDS[kind].aad(ids[i])
          )
        );
      }
      // The schema holds ids to 16 base64url chars and t to the extension
      // tables' keys, so this is a plain file name.
      const file = `${id}.${ext}`;
      store.write(file, opened.length === 1 ? opened[0] : Buffer.concat(opened));
      tally[kind].written++;
      return KINDS[kind].link(file);
    } catch {
      tally[kind].failed.push(String(id));
      return note;
    }
  };
  let entries = 0;
  for (const entry of sorted) {
    try {
      // The day becomes a file name, so it comes only from the instant.
      const day = dayIn(entry.a, tz);
      if (!DAY_RE.test(day)) throw new Error('not a day');
      const plain = diaryEntryPlainSchema.parse(
        JSON.parse(await open(key, entry, entryAad(entry.id)))
      );
      /** @type {string[]} */
      const lines = [];
      for (const { parts, t } of plain.video ?? []) {
        lines.push(await recoverFile('video', parts, DIARY_VIDEO_EXT[t]));
      }
      for (const { id, t } of plain.audio ?? []) {
        lines.push(await recoverFile('audio', [id], DIARY_AUDIO_EXT[t]));
      }
      for (const { id, t } of plain.photos ?? []) {
        lines.push(await recoverFile('photo', [id], PHOTO_EXT[t]));
      }
      const blocks = [plain.text, lines.join('\n'), `_via ${plain.via}_`].filter(Boolean);
      const section = `\n## ${formatTime(entry.a, tz)}\n\n${blocks.join('\n\n')}\n`;
      days.set(day, [...(days.get(day) ?? []), section]);
      entries++;
    } catch {
      const id = String(entry.id);
      failed.push(ID.test(id) ? id : 'invalid id');
    }
  }
  const pages = [...days.keys()].sort().map((day) => ({
    day,
    markdown: `# ${formatDay(day)}\n${(days.get(day) ?? []).join('')}`,
  }));
  return {
    pages,
    entries,
    failed,
    photos: tally.photo.written,
    missingPhotos: tally.photo.missing,
    failedPhotos: tally.photo.failed,
    audio: tally.audio.written,
    missingAudio: tally.audio.missing,
    failedAudio: tally.audio.failed,
    videos: tally.video.written,
    missingVideos: tally.video.missing,
    failedVideos: tally.video.failed,
  };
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
      options: { tz: { type: 'string' }, photos: { type: 'string' } },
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
  const photosDir = parsed.values.photos;
  if (
    photosDir !== undefined &&
    !(existsSync(photosDir) && statSync(photosDir).isDirectory())
  ) {
    console.error('refused: --photos is not a directory');
    return 2;
  }

  // Made on the first write, so a run that cannot open the diary writes nothing.
  const makeOut = () => {
    mkdirSync(out, { recursive: true, mode: 0o700 });
    chmodSync(out, 0o700);
  };
  let result;
  try {
    result = await recoverDiary(
      JSON.parse(readFileSync(exportPath, 'utf8')),
      JSON.parse(rawKey),
      tz,
      photosDir === undefined
        ? undefined
        : {
            read: (id) => {
              const path = join(photosDir, id);
              return existsSync(path) ? new Uint8Array(readFileSync(path)) : null;
            },
            write: (file, bytes) => {
              makeOut();
              writeFileSync(join(out, file), bytes, { mode: 0o600, flag: 'wx' });
            },
          }
    );
  } catch (err) {
    // The message may quote the export: only printable characters reach the terminal.
    const why = err instanceof Error ? err.message : String(err);
    console.error(`cannot recover: ${why.replace(/[^\x20-\x7e]/g, '?')}`);
    return 1;
  }

  makeOut();
  for (const { day, markdown } of result.pages) {
    writeFileSync(join(out, `${day}.md`), markdown, { mode: 0o600, flag: 'wx' });
  }
  console.log(
    `recovered ${result.entries} entries in ${result.pages.length} days to ${out}`
  );
  if (result.photos > 0) console.log(`recovered ${result.photos} photos`);
  if (result.missingPhotos > 0) {
    console.log(
      photosDir === undefined
        ? `${result.missingPhotos} photos not recovered; add them with --photos <dir>`
        : `${result.missingPhotos} photos missing from ${photosDir}`
    );
  }
  if (result.audio > 0) console.log(`recovered ${result.audio} audio files`);
  if (result.missingAudio > 0) {
    console.log(
      photosDir === undefined
        ? `${result.missingAudio} audio files not recovered; add them with --photos <dir>`
        : `${result.missingAudio} audio files missing from ${photosDir}`
    );
  }
  if (result.videos > 0) console.log(`recovered ${result.videos} videos`);
  if (result.missingVideos > 0) {
    console.log(
      photosDir === undefined
        ? `${result.missingVideos} videos not recovered; add them with --photos <dir>`
        : `${result.missingVideos} videos missing from ${photosDir}`
    );
  }
  let code = 0;
  if (result.failed.length > 0) {
    console.error(`${result.failed.length} entries failed: ${result.failed.join(', ')}`);
    code = 1;
  }
  if (result.failedPhotos.length > 0) {
    console.error(
      `${result.failedPhotos.length} photos failed: ${result.failedPhotos.join(', ')}`
    );
    code = 1;
  }
  if (result.failedAudio.length > 0) {
    console.error(
      `${result.failedAudio.length} audio files failed: ${result.failedAudio.join(', ')}`
    );
    code = 1;
  }
  if (result.failedVideos.length > 0) {
    console.error(
      `${result.failedVideos.length} videos failed: ${result.failedVideos.join(', ')}`
    );
    code = 1;
  }
  return code;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
