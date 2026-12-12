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

/** Audio files one entry may carry, beside its photos. */
export const DIARY_AUDIO_PER_ENTRY = 4;

/**
 * The audio types the diary stores (lib/diary/audio.ts sniffs them), each
 * byte for byte as received. Only types Chrome and WebKit both play from a
 * blob; a video file is kept whole and played as sound.
 */
export const DIARY_AUDIO_TYPES = [
  'audio/ogg',
  'audio/mpeg',
  'audio/wav',
  'audio/flac',
  'audio/mp4',
  'video/mp4',
  'audio/webm',
  'video/webm',
] as const;

export type DiaryAudioType = (typeof DIARY_AUDIO_TYPES)[number];

const AUDIO_TYPES: ReadonlySet<string> = new Set(DIARY_AUDIO_TYPES);

/** Whether a stored file's type is audio (else it is a photo). */
export function isAudioType(t: string): t is DiaryAudioType {
  return AUDIO_TYPES.has(t);
}

/** The file extension an audio type is downloaded and recovered under. */
export const DIARY_AUDIO_EXT: Record<DiaryAudioType, string> = {
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/flac': 'flac',
  'audio/mp4': 'm4a',
  'video/mp4': 'mp4',
  'audio/webm': 'webm',
  'video/webm': 'webm',
};

/** An audio file as its entry lists it: id and type. */
export const diaryAudioRefSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{16}$/),
  t: z.enum(DIARY_AUDIO_TYPES),
});

export type DiaryAudioRef = z.output<typeof diaryAudioRefSchema>;

/**
 * An entry's plaintext, once opened. Text may be empty when a photo or audio
 * is attached. Audio has its own field so code that predates it still reads
 * the text and photos.
 */
export const diaryEntryPlainSchema = z
  .object({
    v: z.literal(1),
    text: z.string().max(DIARY_TEXT_MAX),
    at: z.string().max(40),
    via: z.string().max(40),
    photos: z.array(diaryPhotoRefSchema).min(1).max(DIARY_PHOTOS_PER_ENTRY).optional(),
    audio: z.array(diaryAudioRefSchema).min(1).max(DIARY_AUDIO_PER_ENTRY).optional(),
  })
  .refine((p) => p.text.length > 0 || p.photos !== undefined || p.audio !== undefined, {
    message: 'an entry needs text, a photo or audio',
    path: ['text'],
  });
