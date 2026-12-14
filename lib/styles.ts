/**
 * Shared Tailwind class strings.
 *
 * FOCUS_RING lived as two identical copies, in app/(site)/layout.tsx and
 * app/(site)/whisper/page.tsx, with a comment explaining that the copy existed
 * to keep the server layout out of the client bundle. A plain string constant
 * does that too: this module has no imports and no runtime, so importing it
 * from a client component pulls in nothing but the string.
 *
 * One definition matters beyond tidiness. app/auth/keystatic/page.tsx used no
 * focus ring at all and set focus:outline-hidden on its password input, which
 * removed the browser's own indicator and left keyboard users with nothing.
 * Copies do not get audited; a shared constant does.
 */
export const FOCUS_RING =
  'focus:outline-hidden focus-visible:ring-2 focus-visible:ring-blue-600 dark:focus-visible:ring-blue-400 focus-visible:ring-offset-2 focus-visible:ring-offset-white dark:focus-visible:ring-offset-zinc-950 rounded-xs';

// Every in-text link (post bodies, home, sidequests, sign-in). Blue-600 and
// zinc-400 clear AA 4.5:1 on the white and zinc-950 pages; the underline is what tells
// a link from body text (WCAG 1.4.1), so it is drawn in both themes.
export const TEXT_LINK =
  'text-blue-600 underline underline-offset-2 hover:text-blue-700 dark:text-zinc-400 dark:hover:text-zinc-300 dark:decoration-zinc-500';
