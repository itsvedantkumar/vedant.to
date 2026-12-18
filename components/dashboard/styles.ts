// The dashboard's controls: the same classes as the diary's QUIET_BUTTON,
// BOX_BUTTON and DANGER_ACTION (components/diary/timeline.tsx, docs/style.md),
// kept here so a dashboard page does not pull the diary's timeline into its
// bundle.
import { FOCUS_RING } from '@/lib/styles';

export const QUIET_BUTTON = `rounded-md px-2 py-1 text-sm text-gray-500 hover:text-gray-900 dark:text-zinc-400 dark:hover:text-zinc-100 transition-colors ${FOCUS_RING}`;

export const BOX_BUTTON = `inline-flex items-center gap-2 rounded-lg border border-gray-200 px-4 py-2 text-sm tracking-tight text-gray-800 hover:border-gray-400 disabled:opacity-40 dark:border-zinc-800 dark:text-zinc-200 dark:hover:border-zinc-600 transition-colors ${FOCUS_RING}`;

export const DANGER_ACTION = `text-sm font-medium text-red-600 underline-offset-2 hover:underline disabled:opacity-40 dark:text-red-400 ${FOCUS_RING}`;

/** Standalone muted link that turns the accent on hover. */
export const MUTED_LINK = `text-gray-500 hover:text-blue-600 dark:text-zinc-400 dark:hover:text-blue-400 transition-colors ${FOCUS_RING}`;
