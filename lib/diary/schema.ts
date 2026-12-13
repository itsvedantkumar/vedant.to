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

/** The video types the diary stores: what MediaRecorder makes in Chrome and WebKit. */
export const DIARY_VIDEO_TYPES = ['video/mp4', 'video/webm'] as const;

export type DiaryVideoType = (typeof DIARY_VIDEO_TYPES)[number];

/** The file extension a video is downloaded and recovered under. */
export const DIARY_VIDEO_EXT: Record<DiaryVideoType, string> = {
  'video/mp4': 'mp4',
  'video/webm': 'webm',
};

/** Videos one entry may carry. */
export const DIARY_VIDEO_PER_ENTRY = 1;

/**
 * Sealed parts one video may have: 80 × 4 MiB. Reading accepts more than the
 * page records (RECORD_PARTS_MAX in lib/diary/video.ts), so a recording made
 * by a newer page still opens after a rollback.
 */
export const DIARY_VIDEO_PARTS_MAX = 80;

/** The longest recording the page makes. */
export const DIARY_VIDEO_MS_MAX = 5 * 60_000;

/**
 * A video as its entry lists it: its file cut into sealed parts, in order,
 * each an ordinary file in the photo store; its length and pixel size (0 when
 * unknown, as for an agent's video) and its first frame as a JPEG photo.
 */
export const diaryVideoRefSchema = z.object({
  t: z.enum(DIARY_VIDEO_TYPES),
  parts: z
    .array(z.string().regex(/^[A-Za-z0-9_-]{16}$/))
    .min(1)
    .max(DIARY_VIDEO_PARTS_MAX),
  ms: z.number().int().min(0).max(86_400_000),
  w: z.number().int().min(0).max(100_000),
  h: z.number().int().min(0).max(100_000),
  poster: diaryPhotoRefSchema.optional(),
});

export type DiaryVideoRef = z.output<typeof diaryVideoRefSchema>;

/**
 * An entry's plaintext, once opened. Text may be empty when a photo, audio or
 * video is attached. Audio and video have their own fields so code that
 * predates them still reads the text and photos.
 */
export const diaryEntryPlainSchema = z
  .object({
    v: z.literal(1),
    text: z.string().max(DIARY_TEXT_MAX),
    at: z.string().max(40),
    via: z.string().max(40),
    photos: z.array(diaryPhotoRefSchema).min(1).max(DIARY_PHOTOS_PER_ENTRY).optional(),
    audio: z.array(diaryAudioRefSchema).min(1).max(DIARY_AUDIO_PER_ENTRY).optional(),
    video: z.array(diaryVideoRefSchema).min(1).max(DIARY_VIDEO_PER_ENTRY).optional(),
  })
  .refine(
    (p) =>
      p.text.length > 0 ||
      p.photos !== undefined ||
      p.audio !== undefined ||
      p.video !== undefined,
    { message: 'an entry needs text, a photo, audio or video', path: ['text'] }
  );
