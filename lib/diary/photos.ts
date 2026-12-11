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
 * Decoding is bounded: PNG and WebP decode at full size, so one of more than
 * PHOTO_PIXELS_MAX pixels is refused from its header (a 34-byte WebP can
 * claim 16000 × 16000); JPEG keeps sharp's own limit, since it shrinks while
 * loading. One photo is processed at a time per instance (oneAtATime).
 *
 * Storage: the processed image, AES-GCM under the data key and bound to its
 * id (lib/diary/crypto.mjs sealBytes, photoAad), is the R2 object
 * `diary/photos/<id>` in the private backup bucket; its record is in Redis
 * (lib/diary/store.ts), pending until an entry claims it.
 */

import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import sharp from 'sharp';
import { newEntryId, photoAad, sealBytes } from '@/lib/diary/crypto.mjs';
import type { DiaryPhotoRef, DiaryPhotoType } from '@/lib/diary/schema';
import { addPendingPhoto, purgePhotos, stalePhotos } from '@/lib/diary/store';
import { r2Env } from '@/lib/env';
import { r2 } from '@/lib/r2';

/** The longest side a re-encoded photo keeps, in pixels. */
export const PHOTO_SIDE_MAX = 3000;
const QUALITY = 85;
/** The most pixels a PNG or WebP may have: a 50-megapixel decode is about 200 MB. */
export const PHOTO_PIXELS_MAX = 50_000_000;

let queue: Promise<unknown> = Promise.resolve();

/**
 * Runs `work` after every earlier call's work has settled, so image decodes
 * on one instance never overlap; a failure does not stop the next.
 */
export function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const run = queue.then(work, work);
  queue = run.catch(() => {});
  return run;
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
  { ok: true; photo: ProcessedPhoto } | { ok: false; reason: string };

export const NOT_AN_IMAGE = 'not a JPEG, PNG, WebP, GIF or HEIC image';
const UNREADABLE: ProcessResult = { ok: false, reason: 'the image could not be read' };

/**
 * The photo as stored: compressed where that is possible, its metadata kept
 * as the header says. A refusal says why, in words an agent can relay.
 */
export function processPhoto(input: Uint8Array): Promise<ProcessResult> {
  return oneAtATime(() => compress(input));
}

async function compress(input: Uint8Array): Promise<ProcessResult> {
  const t = sniffPhoto(input);
  if (!t) return { ok: false, reason: NOT_AN_IMAGE };
  const asReceived = async (): Promise<ProcessResult> => {
    const meta = await sharp(input)
      .metadata()
      .catch(() => null);
    const size = shown(meta?.width, meta?.pageHeight ?? meta?.height, meta?.orientation);
    return { ok: true, photo: { bytes: new Uint8Array(input), t, ...size } };
  };
  if (t === 'image/heic' || t === 'image/heif' || t === 'image/gif') return asReceived();

  // JPEG keeps sharp's default limit: it shrinks while loading.
  const limitInputPixels = t === 'image/jpeg' ? undefined : PHOTO_PIXELS_MAX;
  // The header only: nothing is decoded yet.
  const meta = await sharp(input, { limitInputPixels: false })
    .metadata()
    .catch(() => null);
  if (!meta) return UNREADABLE;
  if ((meta.pages ?? 1) > 1) return asReceived();
  if (
    limitInputPixels !== undefined &&
    (meta.width ?? 0) * (meta.height ?? 0) > limitInputPixels
  ) {
    return {
      ok: false,
      reason: `the image has too many pixels (more than ${PHOTO_PIXELS_MAX / 1_000_000} million)`,
    };
  }
  try {
    const fitted = sharp(input, { limitInputPixels })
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

export type PhotoStorage = { client: S3Client; bucket: string };

/** Where photo bytes go, or null when R2 or its backup bucket is not configured. */
export function photoStorage(): PhotoStorage | null {
  const bucket = r2Env().backupBucketName;
  return r2 && bucket ? { client: r2, bucket } : null;
}

/** The R2 object key of a photo's encrypted bytes. */
export const photoObjectKey = (id: string) => `diary/photos/${id}`;

/** Expired uploads purged on each save, so they stop counting toward the cap. */
const PURGE_ON_SAVE = 20;

/**
 * Encrypts a processed photo under the data key and stores it as pending
 * for connection `agent`: first a bounded batch of expired uploads is purged
 * (so they stop counting toward the cap), then its record (which enforces
 * the diary's cap and the connection's daily budget), then its bytes. A
 * photo no entry claims within the hour is purged later, bytes and all.
 * Throws when Redis or R2 fails.
 */
export async function savePhoto(
  storage: PhotoStorage,
  key: CryptoKey,
  photo: ProcessedPhoto,
  agent: string
): Promise<
  | { ok: true; ref: DiaryPhotoRef }
  | { ok: false; why: 'full' | 'budget' | 'uninitialized' }
> {
  const now = Date.now();
  await purgeStalePhotos(storage, now, PURGE_ON_SAVE, { trash: false });
  const id = newEntryId();
  const body = await sealBytes(key, photo.bytes, photoAad(id));
  const { t, w, h } = photo;
  const added = await addPendingPhoto(id, { b: body.length, t, w, h, at: now }, agent);
  if (added === 'exists') throw new Error('photo id taken');
  if (added !== 'added') return { ok: false, why: added };
  await storage.client.send(
    new PutObjectCommand({
      Bucket: storage.bucket,
      Key: photoObjectKey(id),
      Body: body,
      ContentType: 'application/octet-stream',
    })
  );
  return { ok: true, ref: { id, t, w, h } };
}

/** A photo's encrypted bytes as a stream, or null when the object is missing. */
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

/**
 * Purges up to `limit` stale photos at `now` (and as many trashed ones, with
 * `trash`): their R2 objects first, then their records, by a script that
 * re-checks each is still stale. A pending upload can be claimed for
 * PHOTO_PENDING_MS and is purged only 5 minutes after that, so no entry can
 * claim one whose bytes are being deleted. Returns how many were purged.
 */
export async function purgeStalePhotos(
  storage: PhotoStorage,
  now: number,
  limit: number,
  { trash }: { trash: boolean }
): Promise<number> {
  const ids = await stalePhotos(now, limit, { trash });
  if (ids.length === 0) return 0;
  const BATCH = 20;
  for (let i = 0; i < ids.length; i += BATCH) {
    await Promise.all(
      ids
        .slice(i, i + BATCH)
        .map((id) =>
          storage.client.send(
            new DeleteObjectCommand({ Bucket: storage.bucket, Key: photoObjectKey(id) })
          )
        )
    );
  }
  return purgePhotos(ids, now);
}
