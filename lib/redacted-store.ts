'use client';

/**
 * Every redacted line on a page opens with one password, so one unlock earns
 * the whole set: the strips on the page are registered here, the clicked one
 * sends them all to /api/redact, and this store holds the texts that come back.
 * A line's key is its sealed string.
 *
 * Earning a line is not the same as showing it. A reader who unlocks one
 * bullet should not have the rest of the page dumped on them at once, so the
 * other strips stay strips. They just stop asking for the password, and open
 * on a click.
 *
 * A module-level store rather than context: the page holding the strips is a
 * server component and the instances are unrelated siblings, so there is no
 * shared client parent to put a provider on.
 *
 * Not persisted. A reload re-seals every line, which is what makes the
 * once-per-reader-per-day unlock notice worth deduping (see lib/redact-notify).
 */

/** Enough for any page; the route takes no more in one request. */
const MAX_LINES = 200;

/** One object per strip on the page: the same line can be on it twice. */
const mounted = new Set<{ line: string }>();
/** Lines the password has bought, whether or not they are on screen yet. */
let known: Record<string, string> = {};
/** The subset the reader has actually opened. */
let shown: Record<string, string> = {};
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}

/** Add a strip to the page's set. Returns the function that takes it out. */
export function register(line: string): () => void {
  const strip = { line };
  mounted.add(strip);
  return () => {
    mounted.delete(strip);
  };
}

/** What one unlock asks for: the clicked line, then every other on the page. */
export function linesOnPage(first: string): string[] {
  const lines = new Set([first]);
  for (const strip of mounted) lines.add(strip.line);
  return [...lines].slice(0, MAX_LINES);
}

/** The plaintext on screen for one line, or null while it is still a strip. */
export function getShown(line: string): string | null {
  return shown[line] ?? null;
}

/** The plaintext this reader has earned but not yet opened, or null. */
export function getKnown(line: string): string | null {
  return known[line] ?? null;
}

/** Nothing is known or shown during SSR, so the server renders every strip. */
export function getSealed(): null {
  return null;
}

/**
 * Bank every line the password opened, and put only the one the reader asked
 * for on screen.
 */
export function learn(texts: Record<string, string>, reveal: string): void {
  known = { ...known, ...texts };
  const text = known[reveal];
  if (text !== undefined) shown = { ...shown, [reveal]: text };
  emit();
}

/** Open a line already paid for. No-op for one that is not. */
export function show(line: string): void {
  const text = known[line];
  if (text === undefined || shown[line] !== undefined) return;
  shown = { ...shown, [line]: text };
  emit();
}
