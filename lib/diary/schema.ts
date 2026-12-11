/**
 * Diary schemas the browser needs too. Zod only: lib/validation.ts pulls in
 * next/server, which must stay out of the client bundle.
 */
import { z } from 'zod';

/** Characters one entry may hold. */
export const DIARY_TEXT_MAX = 20_000;

/** Photos one entry may carry. */
export const DIARY_PHOTOS_PER_ENTRY = 4;

/**
 * The image types the diary stores (lib/diary/photos.ts sniffs them). JPEG,
 * PNG and WebP are compressed on the server; GIF and HEIC/HEIF are stored as
 * received.
 */
export const DIARY_PHOTO_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/heic',
  'image/heif',
] as const;

export type DiaryPhotoType = (typeof DIARY_PHOTO_TYPES)[number];

/** A photo as its entry lists it: id, type and size in pixels (0 when unknown). */
export const diaryPhotoRefSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{16}$/),
  t: z.enum(DIARY_PHOTO_TYPES),
  w: z.number().int().min(0).max(100_000),
  h: z.number().int().min(0).max(100_000),
});

export type DiaryPhotoRef = z.output<typeof diaryPhotoRefSchema>;

/** An entry's plaintext, once opened. Text may be empty when a photo is attached. */
export const diaryEntryPlainSchema = z
  .object({
    v: z.literal(1),
    text: z.string().max(DIARY_TEXT_MAX),
    at: z.string().max(40),
    via: z.string().max(40),
    photos: z.array(diaryPhotoRefSchema).min(1).max(DIARY_PHOTOS_PER_ENTRY).optional(),
  })
  .refine((p) => p.text.length > 0 || p.photos !== undefined, {
    message: 'an entry needs text or a photo',
    path: ['text'],
  });
