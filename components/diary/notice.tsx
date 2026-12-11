// What the diary says when it cannot open, or cannot add a passkey, in plain words.

import { SITE_URL } from '@/lib/constants';
import type { EnrollFailure, UnlockFailure } from '@/lib/diary/unlock';
import { FOCUS_RING } from '@/lib/styles';

export type Notice =
  | UnlockFailure
  | Exclude<EnrollFailure, 'unlock-again'>
  | 'idle'
  | 'no-prf'
  | 'not-linked'
  | 'wrong-key'
  | 'unsupported';

/** The CMS page that mints the diary's one-time setup link (app/auth/keystatic/diary). */
const SETUP_URL = `${SITE_URL}/auth/keystatic/diary`;

const LINK = `underline underline-offset-2 ${FOCUS_RING}`;

/** Announced assertively; the rest are status messages. */
export const isErrorNotice = (notice: Notice) =>
  notice === 'refused' ||
  notice === 'unavailable' ||
  notice === 'wrong-key' ||
  notice === 'unsupported' ||
  notice === 'setup-expired' ||
  notice === 'enroll-no-prf';

const ICLOUD = 'iCloud Keychain (the Passwords app)';

export function NoticeText({ notice }: { notice: Notice }) {
  switch (notice) {
    case 'idle':
      return <>locked after 15 minutes without activity.</>;
    case 'ended':
      return <>your session ended. unlock again.</>;
    case 'no-prf':
      return (
        <>
          this diary passkey unlocked, but it can&apos;t make the key that encrypts your
          diary. open the diary with one that can, then add a passkey saved in {ICLOUD}{' '}
          under agents → passkeys.
        </>
      );
    case 'not-linked':
      return (
        <>
          this passkey isn&apos;t linked to your diary yet. open the diary with one that
          is, then choose &lsquo;link&rsquo; next to it under agents → passkeys.
        </>
      );
    case 'wrong-key':
      return (
        <>
          this passkey couldn&apos;t open your diary here. try Touch ID on this device
          rather than through your phone. nothing is lost: the recovery key can still open
          every entry.
        </>
      );
    case 'no-passkeys':
      return (
        <>
          the diary has no passkey yet. make one once, from the CMS:{' '}
          <a href={SETUP_URL} className={LINK} rel="noreferrer">
            set up the diary passkey
          </a>
          . it brings you back here.
        </>
      );
    case 'setup-expired':
      return (
        <>
          this setup link has expired or was already used. get a new one at{' '}
          <a href={SETUP_URL} className={LINK} rel="noreferrer">
            set up the diary passkey
          </a>
          .
        </>
      );
    case 'setup-used':
      return <>the diary already has a passkey. unlock with it.</>;
    case 'enroll-no-prf':
      return (
        <>
          that passkey can&apos;t make the key that encrypts your diary, so it wasn&apos;t
          saved. try again, and when asked where to save it, choose {ICLOUD}.
        </>
      );
    case 'enroll-exists':
      return <>this device already has a diary passkey.</>;
    case 'enroll-full':
      return <>the diary has ten passkeys, the most it can hold. remove one first.</>;
    case 'cancelled':
      return <>cancelled.</>;
    case 'refused':
      return <>that passkey didn&apos;t work.</>;
    case 'unavailable':
      return <>the diary can&apos;t be reached right now. try again in a moment.</>;
    case 'unsupported':
      return <>this browser can&apos;t use passkeys.</>;
  }
}
