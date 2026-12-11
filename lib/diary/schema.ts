/**
 * Diary schemas the browser needs too. Zod only: lib/validation.ts pulls in
 * next/server, which must stay out of the client bundle.
 */
import { z } from 'zod';

/** Characters one entry may hold. */
export const DIARY_TEXT_MAX = 20_000;

/** An entry's plaintext, once opened. */
export const diaryEntryPlainSchema = z.object({
  v: z.literal(1),
  text: z.string().min(1).max(DIARY_TEXT_MAX),
  at: z.string().max(40),
  via: z.string().max(40),
});
