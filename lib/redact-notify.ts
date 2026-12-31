/**
 * Tells you when someone opens a redacted line.
 *
 * The reveal is not sticky: nothing is stored in the browser, so the same
 * reader unlocks the same line again on every reload. Mailing on each of those
 * would turn one visitor into a dozen notifications and the alert into noise,
 * so the first unlock of a set of lines by an address wins and the rest of the
 * day is quiet. The set is the lines the password really opened, never the page
 * the browser says it is on: that is only quoted.
 *
 * Dependencies are passed in rather than imported: the whole point of this
 * module is that it does not send twice, and that is only worth claiming if a
 * test can watch it not send twice.
 */

import { createHash } from 'node:crypto';
import { takeDailySlot, type DailyStore } from '@/lib/ratelimit';
import { addressHolder } from '@/lib/visitors/network';

/** The slice of the Upstash client this needs. `set` resolves to 'OK' or null. */
export type NoticeStore = DailyStore & {
  set(key: string, value: string, opts: { nx: true; ex: number }): Promise<unknown>;
  del(key: string): Promise<unknown>;
};

export type NoticeDeps = {
  /** Null when Redis is unconfigured, which in production is already a 503. */
  store: NoticeStore | null;
  /** Resolves to whether the mail was accepted. */
  send: (subject: string, text: string) => Promise<boolean>;
};

export type UnlockEvent = {
  /** Path of the page, as the reader's browser reported it. */
  page: string;
  /**
   * The sealed lines the password opened, the clicked one included. One
   * password covers the whole page, so an unlock is one event and one mail, not
   * one per line.
   */
  lines: string[];
  /** Caller address. */
  ip: string;
  /** Preformatted request context: address, user agent, timestamp. */
  context: string;
};

export type NoticeOutcome = 'sent' | 'deduped' | 'capped' | 'failed';

/** One day. Long enough that a reader browsing around does not re-trigger. */
export const NOTICE_WINDOW_SECONDS = 60 * 60 * 24;

/**
 * Notices share the mail quota (100 a day) with the passkey alerts and up to 50
 * whispers (app/api/whisper/route.ts), so they leave it room.
 */
export const NOTICES_PER_DAY = 20;

const SUBJECT = 'redacted line unlocked';
const LAST = "\n\nThis is today's last notice; later unlocks are only in the server log.";

/** One key per set of lines and address, whatever order the lines came in. */
function claimKey({ lines, ip }: UnlockEvent): string {
  const set = createHash('sha256').update(lines.toSorted().join('\n')).digest('hex');
  return `redact:notified:${set}:${addressHolder(ip)}`;
}

export async function announceUnlock(
  { store, send }: NoticeDeps,
  event: UnlockEvent
): Promise<NoticeOutcome> {
  const text = `page, as the browser reported it: ${event.page}\nlines: ${event.lines.length}\n${event.context}`;
  try {
    if (!store) return (await send(SUBJECT, text)) ? 'sent' : 'failed';

    // NX makes claiming the window and checking it one round trip, so two
    // simultaneous unlocks cannot both decide they are the first.
    const key = claimKey(event);
    const claimed = await store.set(key, '1', { nx: true, ex: NOTICE_WINDOW_SECONDS });
    if (claimed !== 'OK') return 'deduped';

    let sent = false;
    try {
      const slot = await takeDailySlot(store, 'redact:notices', NOTICES_PER_DAY);
      if (!slot) {
        console.error('[redact] unlock not mailed: the day has had its notices');
        return 'capped';
      }
      try {
        sent = await send(SUBJECT, slot.number === NOTICES_PER_DAY ? text + LAST : text);
      } finally {
        if (!sent) await slot.release();
      }
      return sent ? 'sent' : 'failed';
    } finally {
      // Only a mail that went out quiets the window: the next unlock tries again.
      if (!sent) await store.del(key);
    }
  } catch (err) {
    // Never surface: the reader has already been given the line, and failing
    // their unlock because an alert did not go out would be the wrong trade.
    console.error('[redact] unlock notice failed:', err);
    return 'failed';
  }
}
