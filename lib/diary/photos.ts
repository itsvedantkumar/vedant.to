/**
 * Diary photos on the server (docs/diary.md): what an image may be, how it
 * is compressed, and where its encrypted bytes live. Node runtime only.
 *
 * Pixels are never turned: the browser honours EXIF orientation. JPEG, PNG
 * and WebP are fitted inside PHOTO_SIDE_MAX (never enlarged) and re-encoded,
 * unless the original is already that small and that type and re-encoding
 * would not shrink it, in which case it is kept byte for byte. GIF, animated
 * WebP and HEIC/HEIF are always stored exactly as received, every byte of
 * metadata included (the bundled sharp cannot decode HEIC, and re-encoding
 * would drop animation).
 *
 * What re-encoding keeps (sharp keepMetadata, checked by hand):
 * - JPEG output: EXIF (GPS, time, camera, orientation), the ICC colour
 *   profile, XMP and IPTC.
 * - WebP output (PNG or WebP with transparency): EXIF, ICC and XMP; IPTC is
 *   dropped.
 * - Dropped from both: JPEG comment (COM) segments, PNG text chunks
 *   (tEXt/zTXt/iTXt other than XMP), and other JPEG APPn segments such as
 *   the multi-picture (MPF) data that holds iPhone depth and HDR gain maps.
 *
 * Decoding is bounded: PNG, WebP and a JPEG in several scans (progressive)
 * decode at full size, so one of more than PHOTO_PIXELS_MAX pixels is refused
 * from its header (a 34-byte WebP can claim 16000 × 16000); a JPEG in one
 * scan keeps sharp's own limit, since it shrinks while loading. What is
 * stored as received is decoded by the owner's browser, so it has a limit
 * too: PHOTO_PIXELS_MAX, or HEIC_PIXELS_MAX for HEIC/HEIF. One photo is
 * processed at a time per instance (oneAtATime); at most
 * PHOTO_QUEUE_WAITING_MAX wait their turn, each holding its bytes, and more
 * are refused as busy. A job is given up, and its decode stopped, after
 * PHOTO_JOB_TIMEOUT_MS so one that never finishes cannot hold the queue.
 *
 * Storage, shared by photos and audio files: the processed image, or an
 * audio file byte for byte, AES-GCM under the data key and bound to its id
 * (lib/diary/crypto.mjs sealBytes with photoAad or audioAad), is the R2
 * object `diary/photos/<id>` in the private backup bucket; its record is in
 * Redis (lib/diary/store.ts), pending until an entry claims it. A save whose
 * R2 write fails, and a file an entry was refused with (discardPending), are
 * undone: record, pending entry, byte count and budget first, then the
 * object. When that delete fails too (R2 down), the ciphertext stays in R2
 * with no record, counting toward no cap. The owner's page may instead write
 * a file's sealed bytes to R2 itself, through a slot (reserveSealed) that is
 * reserved and charged first; an entry claims such a file only once its
 * object is there at the size reserved (missingFiles).
 */

import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import sharp from 'sharp';
import {
  audioAad,
  newEntryId,
  photoAad,
  sealBytes,
  videoAad,
} from '@/lib/diary/crypto.mjs';
import {
  type DiaryAudioType,
  type DiaryPhotoType,
  type DiaryVideoType,
  isAudioType,
} from '@/lib/diary/schema';
import {
  addPendingPhoto,
  dropPendingPhoto,
  purgePhotos,
  stalePhotos,
  type PhotoRecord,
} from '@/lib/diary/store';
import { presign } from '@/lib/diary/presign';
import { r2Env, type R2Credentials } from '@/lib/env';
import { r2 } from '@/lib/r2';

/** The longest side a re-encoded photo keeps, in pixels. */
export const PHOTO_SIDE_MAX = 3000;
const QUALITY = 85;
/**
 * The most pixels an image may have, except HEIC and a JPEG in one scan.
 * Measured: a 7000 × 7000 16-bit RGBA PNG (582 KB, under the upload cap)
 * raises peak memory by about 310 MB; a progressive JPEG takes about 5 bytes
 * a pixel, one in a single scan about 1.
 */
export const PHOTO_PIXELS_MAX = 50_000_000;
/**
 * The most pixels a HEIC/HEIF may have: the largest a phone camera makes
 * (16320 × 12240). It is never decoded here, and few browsers decode it.
 */
const HEIC_PIXELS_MAX = 200_000_000;
/** Jobs that may wait behind the running one in a jobQueue; more are refused. */
export const PHOTO_QUEUE_WAITING_MAX = 8;
/** How long one job may take before its queue moves on. */
export const PHOTO_JOB_TIMEOUT_MS = 20_000;

/** The queue already holds PHOTO_QUEUE_WAITING_MAX waiting jobs. */
export class PhotoQueueBusy extends Error {
  constructor() {
    super('photo queue full');
    this.name = 'PhotoQueueBusy';
  }
}

/** A job ran past PHOTO_JOB_TIMEOUT_MS; it may still be running. */
export class PhotoJobTimeout extends Error {
  constructor() {
    super('photo job timed out');
    this.name = 'PhotoJobTimeout';
  }
}

/**
 * A queue of its own on this instance: the returned function runs `work`
 * after every earlier call's work has settled or timed out, so jobs that hold
 * a lot of memory do not overlap; a failure does not stop the next. Rejects at
 * once with PhotoQueueBusy when PHOTO_QUEUE_WAITING_MAX calls are already
 * waiting behind the running one, and with PhotoJobTimeout when `work` takes
 * longer than PHOTO_JOB_TIMEOUT_MS (the queue cannot stop the work itself,
 * only stop waiting for it).
 */
export function jobQueue(): <T>(work: () => Promise<T>) => Promise<T> {
  let queue: Promise<unknown> = Promise.resolve();
  /** Jobs in the queue: the one running (or about to) and those waiting. */
  let queued = 0;
  return <T>(work: () => Promise<T>): Promise<T> => {
    if (queued > PHOTO_QUEUE_WAITING_MAX) return Promise.reject(new PhotoQueueBusy());
    queued++;
    const start = (): Promise<T> => {
      const late = Promise.withResolvers<never>();
      const timer = setTimeout(
        () => late.reject(new PhotoJobTimeout()),
        PHOTO_JOB_TIMEOUT_MS
      );
      return Promise.race([Promise.resolve().then(work), late.promise]).finally(() => {
        clearTimeout(timer);
        queued--;
      });
    };
    const run = queue.then(start, start);
    queue = run.catch(() => {});
    return run;
  };
}

/** The queue image decodes share. */
export const oneAtATime = jobQueue();

/**
 * `width` turns shared on this instance: the returned function runs `work`
 * once one is free, and holds it until `work` settles, however long that
 * takes. Rejects at once with PhotoQueueBusy when PHOTO_QUEUE_WAITING_MAX
 * calls are already waiting.
 */
export function slots(width: number): <T>(work: () => Promise<T>) => Promise<T> {
  let free = width;
  const waiting: (() => void)[] = [];
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (free > 0) {
      free--;
    } else {
      if (waiting.length >= PHOTO_QUEUE_WAITING_MAX) throw new PhotoQueueBusy();
      const turn = Promise.withResolvers<void>();
      waiting.push(turn.resolve);
      await turn.promise;
    }
    try {
      return await work();
    } finally {
      // The turn passes straight to the next in line, or is free again.
      const next = waiting.shift();
      if (next) next();
      else free++;
    }
  };
}

/** The image type `bytes` start like, by magic bytes; null for anything else. */
export function sniffPhoto(bytes: Uint8Array): DiaryPhotoType | null {
  const ascii = (from: number, to: number) =>
    String.fromCharCode(...bytes.subarray(from, to));
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (ascii(0, 8) === '\x89PNG\r\n\x1a\n') return 'image/png';
  if (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a') return 'image/gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  if (ascii(4, 8) === 'ftyp') {
    const brand = ascii(8, 12);
    if (['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis'].includes(brand)) {
      return 'image/heic';
    }
    if (brand === 'mif1' || brand === 'msf1') return 'image/heif';
  }
  return null;
}

export type ProcessedPhoto = {
  bytes: Uint8Array<ArrayBuffer>;
  t: DiaryPhotoType;
  /** The size the owner sees, orientation applied; 0 when unknown. */
  w: number;
  h: number;
};

/** Width and height as shown: EXIF orientations 5 to 8 turn the image a quarter. */
function shown(width = 0, height = 0, orientation = 1): { w: number; h: number } {
  return orientation >= 5 ? { w: height, h: width } : { w: width, h: height };
}

export type ProcessResult =
  { ok: true; photo: ProcessedPhoto } | { ok: false; reason: string; busy?: true };

export const NOT_AN_IMAGE = 'not a JPEG, PNG, WebP, GIF or HEIC image';
/** Why a photo was refused while the queue is full; the agent may retry. */
export const PHOTO_BUSY = 'the diary is busy with other photos, try again in a moment';
const UNREADABLE: ProcessResult = { ok: false, reason: 'the image could not be read' };

/**
 * The photo as stored: compressed where that is possible, its metadata kept
 * as the header says. A refusal says why, in words an agent can relay;
 * `busy` marks one worth retrying shortly.
 */
export async function processPhoto(input: Uint8Array): Promise<ProcessResult> {
  try {
    return await oneAtATime(() => compress(input));
  } catch (err) {
    if (err instanceof PhotoQueueBusy)
      return { ok: false, reason: PHOTO_BUSY, busy: true };
    if (err instanceof PhotoJobTimeout) {
      return { ok: false, reason: 'the image took too long to process' };
    }
    throw err;
  }
}

/** How far into a HEIC its size properties are looked for: its index comes first. */
const HEIC_INDEX_BYTES = 65_536;

/**
 * The pixels a browser would decode by the container's own word, where that
 * can differ from what sharp reads, or 0: a GIF's screen, which its frames
 * need not fill, and the largest size (`ispe` box) a HEIC names, which sharp
 * cannot always open.
 */
function claimedPixels(t: DiaryPhotoType, input: Uint8Array): number {
  const bytes = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (t === 'image/gif') {
    return bytes.length < 10 ? 0 : bytes.readUInt16LE(6) * bytes.readUInt16LE(8);
  }
  if (t !== 'image/heic' && t !== 'image/heif') return 0;
  const index = bytes.subarray(0, HEIC_INDEX_BYTES);
  let most = 0;
  // Box type, version and flags, then width and height.
  for (let at = index.indexOf('ispe'); at >= 0; at = index.indexOf('ispe', at + 4)) {
    if (at + 16 > index.length) break;
    most = Math.max(most, index.readUInt32BE(at + 8) * index.readUInt32BE(at + 12));
  }
  return most;
}

async function compress(input: Uint8Array): Promise<ProcessResult> {
  const t = sniffPhoto(input);
  if (!t) return { ok: false, reason: NOT_AN_IMAGE };
  const heic = t === 'image/heic' || t === 'image/heif';
  // The header only: nothing is decoded yet.
  const meta = await sharp(input, { limitInputPixels: false })
    .metadata()
    .catch(() => null);
  // A HEIC sharp cannot open is still kept: the owner's device may show it.
  if (!meta && !heic) return UNREADABLE;
  const height = meta?.pageHeight ?? meta?.height;
  const pixels = Math.max((meta?.width ?? 0) * (height ?? 0), claimedPixels(t, input));
  const shrinksLoading = t === 'image/jpeg' && !meta?.isProgressive;
  const max = heic ? HEIC_PIXELS_MAX : PHOTO_PIXELS_MAX;
  if (!shrinksLoading && pixels > max) {
    return {
      ok: false,
      reason: `the image has too many pixels (more than ${max / 1_000_000} million)`,
    };
  }
  if (!meta || heic || t === 'image/gif' || (meta.pages ?? 1) > 1) {
    const size = shown(meta?.width, height, meta?.orientation);
    return { ok: true, photo: { bytes: new Uint8Array(input), t, ...size } };
  }
  try {
    const fitted = sharp(input, { limitInputPixels: shrinksLoading ? undefined : max })
      .timeout({ seconds: PHOTO_JOB_TIMEOUT_MS / 1000 })
      .resize(PHOTO_SIDE_MAX, PHOTO_SIDE_MAX, { fit: 'inside', withoutEnlargement: true })
      .keepMetadata();
    const webp = t !== 'image/jpeg' && meta.hasAlpha;
    const { data, info } = await (
      webp
        ? fitted.webp({ quality: QUALITY })
        : fitted.jpeg({ quality: QUALITY, mozjpeg: true })
    ).toBuffer({ resolveWithObject: true });
    const out: DiaryPhotoType = webp ? 'image/webp' : 'image/jpeg';
    const size = shown(info.width, info.height, meta.orientation);
    // Already small and already this type: the original, byte for byte.
    if (
      out === t &&
      info.width === meta.width &&
      info.height === meta.height &&
      data.length >= input.length
    ) {
      return { ok: true, photo: { bytes: new Uint8Array(input), t, ...size } };
    }
    return { ok: true, photo: { bytes: new Uint8Array(data), t: out, ...size } };
  } catch {
    return UNREADABLE;
  }
}

/** A web stream's chunks as an async iterable; leaving early cancels the stream. */
async function* chunksOf(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/**
 * Reads a body (a request's web stream, or a Node response) into one buffer,
 * or null as soon as it passes `max` bytes: the rest is never pulled, and
 * leaving the loop closes the stream.
 */
export async function readCapped(
  body: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array> | null,
  max: number
): Promise<Uint8Array<ArrayBuffer> | null> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (body) {
    for await (const chunk of body instanceof ReadableStream ? chunksOf(body) : body) {
      total += chunk.length;
      if (total > max) return null;
      chunks.push(chunk);
    }
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

export type PhotoStorage = {
  client: S3Client;
  bucket: string;
  /**
   * R2's keys, to sign direct links with; null when they are not set, absent
   * for a bucket that is never read through links (the second copy).
   */
  signer?: R2Credentials | null;
};

/**
 * Where the bytes of photos and audio files go, or null when R2 or its backup
 * bucket is not configured.
 */
export function photoStorage(): PhotoStorage | null {
  const { backupBucketName: bucket, credentials } = r2Env();
  return r2 && bucket ? { client: r2, bucket, signer: credentials } : null;
}

/** The R2 object key of a photo or audio file's encrypted bytes. */
export const photoObjectKey = (id: string) => `diary/photos/${id}`;

/** How long a read link from readLink works, in seconds. */
export const FILE_LINK_SEC = 300;

/**
 * A link that reads file `id`'s sealed bytes straight from R2 for
 * FILE_LINK_SEC from `now` (GET of that one object only), or null when R2's
 * keys are not set. The caller checks the file is live first.
 */
export function readLink(
  storage: PhotoStorage,
  id: string,
  now = new Date()
): string | null {
  const { signer } = storage;
  if (!signer) return null;
  return presign({
    method: 'GET',
    endpoint: signer.endpoint,
    // Path style, as lib/r2.ts sets forcePathStyle.
    path: `/${storage.bucket}/${photoObjectKey(id)}`,
    region: 'auto',
    accessKeyId: signer.accessKeyId,
    secretAccessKey: signer.secretAccessKey,
    seconds: FILE_LINK_SEC,
    now,
  });
}

/** Expired uploads purged on each save, so they stop counting toward the cap. */
const PURGE_ON_SAVE = 20;

/**
 * Encrypts a photo, audio file or video part under the data key, bound to
 * its id, and stores it as pending for connection `agent` (storeSealed).
 * `w` and `h` are 0 for audio and video. The kind picks the sealing label
 * (videoAad when `k` marks a video part, else audioAad or photoAad by type),
 * so the label and the record can never disagree. Throws when Redis fails
 * before the write.
 */
export async function savePhoto<
  T extends DiaryPhotoType | DiaryAudioType | DiaryVideoType,
>(
  storage: PhotoStorage,
  key: CryptoKey,
  file: { bytes: Uint8Array<ArrayBuffer>; t: T; w: number; h: number; k?: 'v' },
  agent: string
): Promise<
  | { ok: true; ref: { id: string; t: T; w: number; h: number } }
  | { ok: false; why: 'full' | 'budget' | 'gone' | 'uninitialized' | 'storage' }
> {
  const id = newEntryId();
  const aad =
    file.k === 'v' ? videoAad(id) : isAudioType(file.t) ? audioAad(id) : photoAad(id);
  const body = await sealBytes(key, file.bytes, aad);
  const { t, w, h, k } = file;
  const stored = await storeSealed(storage, { id, body, t, w, h, k }, agent);
  if (!stored.ok) {
    if (stored.why === 'exists') throw new Error('photo id taken');
    return { ok: false, why: stored.why };
  }
  return { ok: true, ref: { id, t, w, h } };
}

/**
 * Stores a file already sealed (by savePhoto, or by the owner's page) as
 * pending for uploader `agent`: first a bounded batch of expired uploads is
 * purged (so they stop counting toward the cap; a cleanup that fails is
 * logged and left for the next save or the nightly backup, never in the way
 * of this one), then its record (which enforces the diary's cap and the
 * uploader's daily budget, and refuses a connection turned off meanwhile, and
 * a taken id before anything is written, so a stored object is never
 * overwritten), then its bytes. A file no entry claims within the hour is
 * purged later, bytes and all.
 *
 * When the R2 write fails the answer is `storage`: the record is dropped
 * (dropPendingPhoto: pending entry, byte count and budget go with it), then
 * the object deleted in case the write landed after all. A failed drop is
 * swallowed: the record then stays pending and the purge, after
 * PHOTO_PENDING_MS plus 5 minutes, deletes the object before it forgets the
 * record. Throws when Redis fails before the write.
 */
export async function storeSealed(
  storage: PhotoStorage,
  file: {
    id: string;
    body: Uint8Array<ArrayBuffer>;
    t: PhotoRecord['t'];
    w: number;
    h: number;
    k?: 'v';
  },
  agent: string
): Promise<
  | { ok: true }
  | {
      ok: false;
      why: 'exists' | 'full' | 'budget' | 'gone' | 'uninitialized' | 'storage';
    }
> {
  const now = Date.now();
  const cleanup = await purgeStalePhotos(storage, now, PURGE_ON_SAVE, {
    trash: false,
  }).catch(() => null);
  if (!cleanup || cleanup.failed > 0) console.error('[diary] photo cleanup failed');
  const { id, body, t, w, h, k } = file;
  const added = await addPendingPhoto(id, { b: body.length, t, w, h, at: now, k }, agent);
  if (added !== 'added') return { ok: false, why: added };
  const object = { Bucket: storage.bucket, Key: photoObjectKey(id) };
  try {
    await storage.client.send(
      new PutObjectCommand({
        ...object,
        Body: body,
        ContentType: 'application/octet-stream',
      })
    );
  } catch (err) {
    // The record goes first: the agent is told nothing was saved, so nothing
    // may count against it. Then the object, in case the write landed after
    // all; if that delete fails too, the ciphertext stays in R2 with no
    // record, counting toward no cap. When the drop fails the record stays
    // pending, and the purge deletes the object before it forgets the record.
    if (await dropPendingPhoto(id, agent).catch(() => false)) {
      await storage.client.send(new DeleteObjectCommand(object)).catch(() => null);
    }
    console.error(
      `[diary] file store failed (${err instanceof Error ? err.name : typeof err})`
    );
    return { ok: false, why: 'storage' };
  }
  return { ok: true };
}

/** How long an upload slot from reserveSealed works, in seconds. */
export const FILE_SLOT_SEC = 120;

/**
 * How long after its slot was given an owner's pending file outlives a
 * DELETE: the slot's link, plus a minute for R2's clock to differ from ours.
 * Dropped sooner, a write that lands late would leave an object that counts
 * toward nothing and that no purge would ever find; kept, the purge deletes it.
 */
export const FILE_SLOT_KEEP_MS = (FILE_SLOT_SEC + 60) * 1000;

/**
 * Reserves file `id` (`b` sealed bytes, already sealed in the owner's page)
 * as pending for uploader `agent`, and answers a link that writes its bytes
 * straight to R2 for FILE_SLOT_SEC, so they skip this function. The order of
 * storeSealed: a bounded purge of expired uploads, then the record, which
 * refuses a taken id and charges the diary's cap and the uploader's daily
 * budget before any link exists. The link is a PUT of that one object only,
 * signed with its exact length, an octet-stream type and `If-None-Match: *`,
 * so it cannot write more than was charged, nor overwrite a stored object.
 * Nothing is reserved (`storage`) when R2's keys are not set. Whether the
 * bytes arrived is checked when an entry claims the file (missingFiles); a
 * slot never used is purged with the other expired uploads. Throws when
 * Redis fails.
 */
export async function reserveSealed(
  storage: PhotoStorage,
  file: { id: string; b: number; t: PhotoRecord['t']; w: number; h: number; k?: 'v' },
  agent: string,
  now = new Date()
): Promise<
  | { ok: true; url: string }
  | {
      ok: false;
      why: 'exists' | 'full' | 'budget' | 'gone' | 'uninitialized' | 'storage';
    }
> {
  const { signer } = storage;
  // Before anything is written: with no way to sign, there is nothing to undo.
  if (!signer) return { ok: false, why: 'storage' };
  const at = now.getTime();
  const cleanup = await purgeStalePhotos(storage, at, PURGE_ON_SAVE, {
    trash: false,
  }).catch(() => null);
  if (!cleanup || cleanup.failed > 0) console.error('[diary] photo cleanup failed');
  const { id, b, t, w, h, k } = file;
  const added = await addPendingPhoto(id, { b, t, w, h, at, k }, agent);
  if (added !== 'added') return { ok: false, why: added };
  const url = presign({
    method: 'PUT',
    endpoint: signer.endpoint,
    path: `/${storage.bucket}/${photoObjectKey(id)}`,
    region: 'auto',
    accessKeyId: signer.accessKeyId,
    secretAccessKey: signer.secretAccessKey,
    seconds: FILE_SLOT_SEC,
    now,
    headers: {
      'content-length': String(b),
      'content-type': 'application/octet-stream',
      'if-none-match': '*',
    },
  });
  return { ok: true, url };
}

/** HeadObject requests missingFiles keeps in flight at once. */
const HEADS_IN_FLIGHT = 16;

/**
 * The ids among `files` whose R2 object is absent or not exactly `b` bytes,
 * in their order: what an entry may not claim. One HeadObject per file,
 * HEADS_IN_FLIGHT at a time. Throws when R2 fails for any other reason.
 */
export async function missingFiles(
  storage: PhotoStorage,
  files: { id: string; b: number }[]
): Promise<string[]> {
  const missing = new Array<boolean>(files.length);
  let next = 0;
  const worker = async () => {
    while (next < files.length) {
      const i = next++;
      const { id, b } = files[i];
      try {
        const head = await storage.client.send(
          new HeadObjectCommand({ Bucket: storage.bucket, Key: photoObjectKey(id) })
        );
        missing[i] = head.ContentLength !== b;
      } catch (err) {
        if (err instanceof Error && err.name === 'NotFound') missing[i] = true;
        else throw err;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(HEADS_IN_FLIGHT, files.length) }, worker)
  );
  return files.filter((_, i) => missing[i]).map((f) => f.id);
}

/**
 * Undoes the pending photos and audio files `ids` of connection `agent`, as
 * when the entry they were stored for is refused: each record still pending
 * is dropped (dropPendingPhoto), then the objects of those dropped are
 * deleted in one quiet DeleteObjects call. A file an entry claimed, even one
 * whose claim lands during this call, is left alone. Never throws: a failure
 * is logged; a record left behind is purged with the other expired uploads,
 * an object left behind holds ciphertext that counts toward no cap.
 */
export async function discardPending(
  storage: PhotoStorage,
  ids: string[],
  agent: string
): Promise<void> {
  if (ids.length === 0) return;
  let failed = false;
  // Dropping first is what keeps a claimed file whole: add_entry discards
  // even when addEntry threw, and a script call that timed out here can still
  // land on Redis. DROP_PHOTO_LUA and ADD_ENTRY_LUA are atomic, so either the
  // drop wins (the late entry is refused, photo-gone) or the claim does (the
  // drop answers 0 and the object is kept).
  const dropped = await Promise.all(
    ids.map((id) =>
      dropPendingPhoto(id, agent).catch(() => {
        failed = true;
        return false;
      })
    )
  );
  const gone = ids.filter((_, i) => dropped[i]);
  if (gone.length > 0) {
    const sent = await storage.client
      .send(
        new DeleteObjectsCommand({
          Bucket: storage.bucket,
          Delete: {
            Objects: gone.map((id) => ({ Key: photoObjectKey(id) })),
            Quiet: true,
          },
        })
      )
      .catch(() => null);
    if (!sent || (sent.Errors?.length ?? 0) > 0) failed = true;
  }
  if (failed) console.error('[diary] discarding files failed');
}

/** A photo or audio file's encrypted bytes as a stream, or null when the object is missing. */
export async function readPhotoObject(
  storage: PhotoStorage,
  id: string
): Promise<{ body: ReadableStream<Uint8Array>; length: number | null } | null> {
  try {
    const got = await storage.client.send(
      new GetObjectCommand({ Bucket: storage.bucket, Key: photoObjectKey(id) })
    );
    if (!got.Body) return null;
    return { body: got.Body.transformToWebStream(), length: got.ContentLength ?? null };
  } catch (err) {
    if (err instanceof Error && err.name === 'NoSuchKey') return null;
    throw err;
  }
}

/** Keys per DeleteObjects call: the S3 API's own limit. */
const DELETE_BATCH = 1000;

/**
 * Purges up to `limit` stale photos and audio files at `now` (and as many trashed ones, with
 * `trash`): their R2 objects first, in DeleteObjects batches, then the
 * records of those whose object is gone, by a script that re-checks each is
 * still stale. A photo whose delete failed keeps its record and is tried
 * again next time. A pending upload can be claimed for PHOTO_PENDING_MS and
 * is purged only 5 minutes after that, so no entry can claim one whose bytes
 * are being deleted. Throws only when Redis fails.
 */
export async function purgeStalePhotos(
  storage: PhotoStorage,
  now: number,
  limit: number,
  { trash }: { trash: boolean }
): Promise<{ purged: number; failed: number }> {
  const ids = await stalePhotos(now, limit, { trash });
  if (ids.length === 0) return { purged: 0, failed: 0 };
  const batches: string[][] = [];
  for (let i = 0; i < ids.length; i += DELETE_BATCH) {
    batches.push(ids.slice(i, i + DELETE_BATCH));
  }
  const settled = await Promise.allSettled(
    batches.map((batch) =>
      storage.client.send(
        new DeleteObjectsCommand({
          Bucket: storage.bucket,
          Delete: {
            Objects: batch.map((id) => ({ Key: photoObjectKey(id) })),
            Quiet: true,
          },
        })
      )
    )
  );
  const deleted = settled.flatMap((result, i) => {
    if (result.status === 'rejected') return [];
    const refused = new Set(result.value.Errors?.map((error) => error.Key));
    return batches[i].filter((id) => !refused.has(photoObjectKey(id)));
  });
  return { purged: await purgePhotos(deleted, now), failed: ids.length - deleted.length };
}
