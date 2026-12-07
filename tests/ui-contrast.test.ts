// Covers TEXT_LINK in lib/styles.ts, the class every in-text link uses.
// Colours resolve through the palette pinned in app/globals.css, the values the
// site actually ships, and ratios use the WCAG 2 relative-luminance formula.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { TEXT_LINK } from '@/lib/styles';

const palette = new Map(
  [
    ...readFileSync(join(process.cwd(), 'app/globals.css'), 'utf-8').matchAll(
      /--color-([a-z]+-\d+):\s*(#[0-9a-f]{6});/g
    ),
  ].map(([, name, hex]) => [name, hex])
);

// Page backgrounds from app/(site)/layout.tsx: bg-white, dark:bg-zinc-950.
// zinc-950 is not pinned, so this is Tailwind v4's oklch(14.1% 0.005 285.823)
// in sRGB.
const THEMES = [
  { name: 'light', variant: '', background: '#ffffff' },
  { name: 'dark', variant: 'dark:', background: '#09090b' },
];

const tokens = TEXT_LINK.split(/\s+/);

function colour(prefix: string, utility: 'text' | 'decoration'): string | undefined {
  const pattern = new RegExp(`^${prefix}${utility}-([a-z]+-\\d+)$`);
  const name = tokens.map((t) => pattern.exec(t)?.[1]).find(Boolean);
  if (!name) return undefined;
  const hex = palette.get(name);
  assert.ok(hex, `${name} is not pinned in app/globals.css`);
  return hex;
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function ratio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

for (const { name, variant, background } of THEMES) {
  test(`${name}: link text and hover text meet AA 4.5:1`, () => {
    for (const prefix of [variant, `${variant}hover:`]) {
      const fg = colour(prefix, 'text');
      assert.ok(fg, `TEXT_LINK has no ${prefix}text-* colour`);
      const r = ratio(fg, background);
      assert.ok(r >= 4.5, `${prefix}text ${fg} on ${background} is ${r.toFixed(2)}:1`);
    }
  });

  // Links are told apart from body text by the underline (WCAG 1.4.1), so it
  // must be drawn in both themes and be visible as a non-text element (3:1).
  test(`${name}: link is underlined with a visible decoration`, () => {
    assert.ok(tokens.includes('underline'), 'TEXT_LINK is not underlined in every theme');
    const decoration = colour(variant, 'decoration') ?? colour(variant, 'text');
    assert.ok(decoration);
    const r = ratio(decoration, background);
    assert.ok(
      r >= 3,
      `${name} underline ${decoration} on ${background} is ${r.toFixed(2)}:1`
    );
  });
}
