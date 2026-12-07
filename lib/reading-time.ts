import { readFileSync } from 'fs';
import { join } from 'path';

type ReadingStats = { words: number; minutes: number };

/** Word count and minutes at 200 wpm (at least 1) of an .mdoc source, frontmatter excluded. */
export function readingStats(source: string): ReadingStats {
  const body = source.replace(/^---[\s\S]*?---/, '').trim();
  const words = body.split(/\s+/).filter(Boolean).length;
  return { words, minutes: Math.max(1, Math.ceil(words / 200)) };
}

export function getReadingStats(slug: string): ReadingStats {
  if (!/^[a-z0-9-]+$/i.test(slug)) return { words: 0, minutes: 1 };
  let source: string;
  try {
    source = readFileSync(join(process.cwd(), 'content/posts', `${slug}.mdoc`), 'utf-8');
  } catch {
    return { words: 0, minutes: 1 };
  }
  return readingStats(source);
}
