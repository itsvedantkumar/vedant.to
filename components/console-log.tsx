'use client';

import { useEffect } from 'react';

const dim = 'color:#3f3f46;font-family:monospace;font-size:11px;line-height:1.4';
const fade = 'color:#52525b;font-family:monospace;font-size:10px';

// Logs one drawing and, a beat later, its caption. The drawings stay in the
// server module (post-console-art.tsx) so a page ships only its own.
export function ConsoleLog({ lines, caption }: { lines: string; caption: string }) {
  useEffect(() => {
    // No console.clear() here: clearing a visitor's console on every page view
    // is hostile, and it would also wipe the EasterEgg logs from app/layout.tsx.
    console.log('%c' + lines, dim);
    const t = setTimeout(() => console.log('%c' + caption, fade), 800);
    return () => clearTimeout(t);
  }, [lines, caption]);

  return null;
}
