// What the diary says when it cannot open, in plain words.

import { SITE_URL } from '@/lib/constants';
import { FOCUS_RING } from '@/lib/styles';

export type Notice =
  | 'idle'
  | 'no-prf'
  | 'not-linked'
  | 'wrong-key'
  | 'no-passkeys'
  | 'cancelled'
  | 'refused'
  | 'unavailable'
  | 'unsupported';

/** The CMS's passkey page; adding a passkey there makes it usable here too. */
const ENROLL_URL = `${SITE_URL}/auth/keystatic/enroll`;

const LINK = `underline underline-offset-2 ${FOCUS_RING}`;

/** Announced assertively; the rest are status messages. */
export const isErrorNotice = (notice: Notice) =>
  notice === 'refused' ||
  notice === 'unavailable' ||
  notice === 'wrong-key' ||
  notice === 'unsupported';

export function NoticeText({ notice }: { notice: Notice }) {
  switch (notice) {
    case 'idle':
      return <>locked after 15 minutes without activity.</>;
    case 'no-prf':
      return (
        <>
          your passkey unlocked, but it can&apos;t make the key that encrypts your diary.
          passkeys saved in iCloud Keychain (the Passwords app) can. add one at{' '}
          <a href={ENROLL_URL} className={LINK} rel="noreferrer">
            manage devices
          </a>
          ; when your Mac asks where to save it, choose iCloud Keychain. then come back.
        </>
      );
    case 'not-linked':
      return (
        <>
          this passkey isn&apos;t set up for your diary yet. open the diary with the
          passkey you used first, then choose &lsquo;add another passkey&rsquo; under
          agents.
        </>
      );
    case 'wrong-key':
      return (
        <>
          this passkey couldn&apos;t open your diary here. try Touch ID on this device
          rather than through your phone. nothing is lost: the recovery key can still open
          every page.
        </>
      );
    case 'no-passkeys':
      return (
        <>
          no passkeys yet. add one at{' '}
          <a href={ENROLL_URL} className={LINK} rel="noreferrer">
            manage devices
          </a>
          , then come back.
        </>
      );
    case 'cancelled':
      return <>unlock cancelled.</>;
    case 'refused':
      return <>that passkey didn&apos;t work.</>;
    case 'unavailable':
      return <>the diary can&apos;t be reached right now. try again in a moment.</>;
    case 'unsupported':
      return <>this browser can&apos;t use passkeys.</>;
  }
}
