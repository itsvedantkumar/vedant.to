// The dashboard's controls: QUIET_BUTTON is the same class as the diary's
// (components/diary/timeline.tsx, docs/style.md), kept here so a dashboard page
// does not pull the diary's timeline into its bundle.
import { FOCUS_RING } from '@/lib/styles';

export const QUIET_BUTTON = `rounded-md px-2 py-1 text-sm text-gray-500 hover:text-gray-900 dark:text-zinc-400 dark:hover:text-zinc-100 transition-colors ${FOCUS_RING}`;

/** Standalone muted link that turns the accent on hover. */
export const MUTED_LINK = `text-gray-500 hover:text-blue-600 dark:text-zinc-400 dark:hover:text-blue-400 transition-colors ${FOCUS_RING}`;
