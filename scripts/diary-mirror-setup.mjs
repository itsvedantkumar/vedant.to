#!/usr/bin/env node
// Makes the diary's second copy on Backblaze B2 (docs/diary.md, "Second
// copy"): a private bucket with no lifecycle rules, so every version of every
// file is kept, and two application keys held to that bucket alone:
//
//   diary-mirror-write  list and add files, never read or delete them (the
//                       site's DIARY_MIRROR_KEY_ID / _APPLICATION_KEY)
//   diary-mirror-read   list and read files, never add or delete them (the
//                       Mac's, for scripts/diary-mirror-pull.mjs)
//
//   node scripts/diary-mirror-setup.mjs <bucket-name> <out.env>
//
// Run it through the secrets catalog with B2_MASTER_KEY_ID and
// B2_MASTER_APPLICATION_KEY mapped to the master application key. An existing
// bucket of that name is reused when it is private and keeps every version.
// The keys are written only to <out.env>, a new 0600 file at an absolute path
// outside any git checkout, as ENDPOINT, REGION, BUCKET, WRITE_KEY_ID,
// WRITE_APPLICATION_KEY, READ_KEY_ID and READ_APPLICATION_KEY; the terminal
// sees the bucket, endpoint, region and key names, never a key. The file is
// made before the first B2 call, so a path it cannot be made at costs nothing,
// and removed again when setup fails.
//
// B2 Native API v4: https://www.backblaze.com/apidocs/b2-authorize-account,
// b2-list-buckets, b2-create-bucket and b2-create-key.

import { spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  openSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const USAGE = 'usage: node scripts/diary-mirror-setup.mjs <bucket-name> <out.env>';

const AUTHORIZE_URL = 'https://api.backblazeb2.com/b2api/v4/b2_authorize_account';
const CALL_TIMEOUT_MS = 30_000;

/** B2's own rule for bucket names. */
const BUCKET_NAME = /^(?!b2-)[A-Za-z0-9-]{6,63}$/;
/** What a key id or key may be before it goes into a dotenv line unquoted. */
const KEY_TEXT = /^[A-Za-z0-9+/=_.-]{1,256}$/;
/** A B2 error code, the only part of a refusal that is printed. */
const ERROR_CODE = /^[a-z_]{1,64}$/;

const WRITE_KEY = {
  keyName: 'diary-mirror-write',
  capabilities: ['listAllBucketNames', 'listBuckets', 'listFiles', 'writeFiles'],
};
const READ_KEY = {
  keyName: 'diary-mirror-read',
  capabilities: ['listAllBucketNames', 'listBuckets', 'listFiles', 'readFiles'],
};

/**
 * @typedef {{ keyName: string, applicationKeyId: string, applicationKey: string }} MadeKey
 */

/**
 * One B2 call: the parsed JSON body of a 2xx answer, else an error naming the
 * call, the status and B2's error code (never its message).
 * @param {typeof fetch} fetchImpl
 * @param {string} call
 * @param {string} url
 * @param {RequestInit} init
 * @returns {Promise<Record<string, any>>}
 */
async function b2(fetchImpl, call, url, init) {
  const res = await fetchImpl(url, {
    ...init,
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
  /** @type {any} */
  let body = null;
  try {
    body = await res.json();
  } catch {
    // Named below by status alone.
  }
  if (!res.ok) {
    const code =
      typeof body?.code === 'string' && ERROR_CODE.test(body.code) ? ` ${body.code}` : '';
    throw new Error(`${call} failed: HTTP ${res.status}${code}`);
  }
  if (!body || typeof body !== 'object') throw new Error(`unexpected ${call} response`);
  return body;
}

/**
 * Makes (or reuses) the bucket and makes both keys.
 * @param {{ fetch: typeof fetch, keyId: string, key: string, bucketName: string }} opts
 * @returns {Promise<{
 *   bucket: string,
 *   created: boolean,
 *   endpoint: string,
 *   region: string,
 *   write: MadeKey,
 *   read: MadeKey,
 * }>}
 */
export async function setup({ fetch: fetchImpl, keyId, key, bucketName }) {
  const auth = await b2(fetchImpl, 'b2_authorize_account', AUTHORIZE_URL, {
    method: 'GET',
    headers: {
      Authorization: `Basic ${Buffer.from(`${keyId}:${key}`).toString('base64')}`,
    },
  });
  const accountId = auth.accountId;
  const token = auth.authorizationToken;
  const storage = auth.apiInfo?.storageApi;
  const apiUrl = storage?.apiUrl;
  const s3ApiUrl = storage?.s3ApiUrl;
  /** @type {URL | null} */
  let api = null;
  /** @type {URL | null} */
  let s3 = null;
  try {
    api = new URL(apiUrl);
    s3 = new URL(s3ApiUrl);
  } catch {
    // Refused below.
  }
  const region = s3?.hostname.split('.')[1] ?? '';
  if (
    typeof accountId !== 'string' ||
    !accountId ||
    typeof token !== 'string' ||
    !token ||
    api?.protocol !== 'https:' ||
    s3?.protocol !== 'https:' ||
    !/^[a-z0-9-]{1,64}$/.test(region)
  ) {
    throw new Error('unexpected b2_authorize_account response');
  }

  /** @param {string} call @param {Record<string, unknown>} body */
  const post = (call, body) =>
    b2(fetchImpl, call, `${api.origin}/b2api/v4/${call}`, {
      method: 'POST',
      headers: { Authorization: token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  const listed = await post('b2_list_buckets', { accountId, bucketName });
  if (!Array.isArray(listed.buckets))
    throw new Error('unexpected b2_list_buckets response');
  const existing = listed.buckets.find(
    (/** @type {any} */ b) => b?.bucketName === bucketName
  );
  let bucketId;
  if (existing) {
    // Reused only if it is what this script would have made.
    if (
      existing.bucketType !== 'allPrivate' ||
      (Array.isArray(existing.lifecycleRules) && existing.lifecycleRules.length > 0)
    ) {
      throw new Error(`bucket ${bucketName} is not private with every version kept`);
    }
    bucketId = existing.bucketId;
  } else {
    const made = await post('b2_create_bucket', {
      accountId,
      bucketName,
      bucketType: 'allPrivate',
    });
    bucketId = made.bucketId;
  }
  if (typeof bucketId !== 'string' || !bucketId) {
    throw new Error(
      `unexpected ${existing ? 'b2_list_buckets' : 'b2_create_bucket'} response`
    );
  }

  /** @param {{ keyName: string, capabilities: string[] }} spec @returns {Promise<MadeKey>} */
  const makeKey = async (spec) => {
    const made = await post('b2_create_key', {
      accountId,
      ...spec,
      bucketIds: [bucketId],
    });
    // Kept only if B2 says it holds the key to this bucket alone.
    if (
      typeof made.applicationKeyId !== 'string' ||
      !KEY_TEXT.test(made.applicationKeyId) ||
      typeof made.applicationKey !== 'string' ||
      !KEY_TEXT.test(made.applicationKey) ||
      !Array.isArray(made.bucketIds) ||
      made.bucketIds.length !== 1 ||
      made.bucketIds[0] !== bucketId
    ) {
      throw new Error('unexpected b2_create_key response');
    }
    return {
      keyName: spec.keyName,
      applicationKeyId: made.applicationKeyId,
      applicationKey: made.applicationKey,
    };
  };
  const write = await makeKey(WRITE_KEY);
  const read = await makeKey(READ_KEY);
  return {
    bucket: bucketName,
    created: !existing,
    endpoint: s3.origin,
    region,
    write,
    read,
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

/** The work tree holding dir, or null when it is in none. @param {string} dir */
function gitTop(dir) {
  // GIT_DIR / GIT_WORK_TREE (set inside git hooks) would answer for that repo
  // instead of dir's.
  const { GIT_DIR: _dir, GIT_WORK_TREE: _tree, ...env } = process.env;
  const git = spawnSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], {
    encoding: 'utf8',
    env,
  });
  return git.status === 0 && git.stdout.trim() ? realResolve(git.stdout.trim()) : null;
}

/** Why the out file is refused, or null when the keys may go there. @param {string} outArg */
function refusal(outArg) {
  if (!isAbsolute(outArg)) return 'the out path must be absolute';
  const out = realResolve(outArg);
  let near = dirname(out);
  while (!existsSync(near) && dirname(near) !== near) near = dirname(near);
  const roots = [realResolve(ROOT), gitTop(process.cwd()), gitTop(near)];
  if (roots.some((root) => root && isInside(out, root))) {
    return 'the out path is inside a git checkout; choose one outside it';
  }
  if (existsSync(out)) return 'the out path exists; choose a new file';
  return null;
}

/**
 * @param {string[]} args
 * @param {typeof fetch} [fetchImpl]
 * @returns {Promise<number>} exit code
 */
export async function main(args, fetchImpl = globalThis.fetch) {
  const [bucketName, outArg] = args;
  if (!bucketName || !outArg || args.length > 2) {
    console.error(USAGE);
    return 2;
  }
  if (!BUCKET_NAME.test(bucketName)) {
    console.error('refused: a bucket name is 6 to 63 letters, digits and "-"');
    return 2;
  }
  const refused = refusal(outArg);
  if (refused) {
    console.error(`refused: ${refused}`);
    return 2;
  }
  const keyId = process.env.B2_MASTER_KEY_ID;
  const key = process.env.B2_MASTER_APPLICATION_KEY;
  if (!keyId || !key) {
    console.error('B2_MASTER_KEY_ID and B2_MASTER_APPLICATION_KEY must be set');
    return 1;
  }

  const out = realResolve(outArg);
  /** @param {unknown} err */
  const code = (err) => /** @type {NodeJS.ErrnoException} */ (err).code ?? 'error';
  let fd;
  try {
    fd = openSync(out, 'wx', 0o600);
  } catch (err) {
    console.error(`cannot write ${out} (${code(err)})`);
    return 1;
  }

  let made;
  try {
    made = await setup({ fetch: fetchImpl, keyId, key, bucketName });
  } catch (err) {
    closeSync(fd);
    unlinkSync(out);
    // Every message thrown here is made by setup() or fetch, never holds a key.
    const why = !(err instanceof Error)
      ? 'unknown error'
      : err.name === 'TimeoutError'
        ? 'a B2 call timed out'
        : err.message;
    console.error(`cannot set up: ${why}`);
    return 1;
  }
  const lines = [
    `ENDPOINT=${made.endpoint}`,
    `REGION=${made.region}`,
    `BUCKET=${made.bucket}`,
    `WRITE_KEY_ID=${made.write.applicationKeyId}`,
    `WRITE_APPLICATION_KEY=${made.write.applicationKey}`,
    `READ_KEY_ID=${made.read.applicationKeyId}`,
    `READ_APPLICATION_KEY=${made.read.applicationKey}`,
  ];
  try {
    writeSync(fd, `${lines.join('\n')}\n`);
  } catch (err) {
    console.error(
      `cannot write ${out} (${code(err)}); the keys ${made.write.keyName} and ${made.read.keyName} were made: delete them on Backblaze's website and run again`
    );
    unlinkSync(out);
    return 1;
  } finally {
    closeSync(fd);
  }
  console.log(`bucket ${made.bucket} (${made.created ? 'created' : 'existing, reused'})`);
  console.log(`endpoint ${made.endpoint}`);
  console.log(`region ${made.region}`);
  console.log(
    `keys ${made.write.keyName} (list and add files), ${made.read.keyName} (list and read files)`
  );
  console.log(`wrote ${out} (0600)`);
  return 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
