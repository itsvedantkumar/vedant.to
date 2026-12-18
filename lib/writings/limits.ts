// Shared by the schema (lib/validation.ts) and the editor (a client
// component), so the browser bundle gets two numbers and nothing else.

/** Longest title a note may carry, in UTF-16 code units. */
export const WRITING_TITLE_MAX = 200;
/** Longest body a note may carry, in UTF-16 code units. */
export const WRITING_BODY_MAX = 50_000;
