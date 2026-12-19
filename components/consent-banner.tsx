'use client';

import { answerConsent } from '@/lib/consent';
import { FOCUS_RING } from '@/lib/styles';

const BUTTON = `min-h-11 px-3 text-sm transition-colors ${FOCUS_RING}`;

/**
 * The consent question (lib/consent.ts), loaded only for a reader the proxy
 * asked (ConsentSlot): a plain bar over the page's bottom edge, so nothing on
 * the page moves. A yes starts analytics at once, without a reload.
 */
export default function ConsentBanner({ onAnswer }: { onAnswer: () => void }) {
  const answer = (value: 'yes' | 'no') => {
    answerConsent(value, document, window, window.location.hostname);
    onAnswer();
  };
  return (
    <section
      aria-label="cookie consent"
      className="fixed inset-x-0 bottom-0 z-50 border-t border-gray-200 dark:border-zinc-800 bg-white dark:bg-zinc-950 px-8 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]"
    >
      <div className="max-w-[60ch] mx-auto flex flex-wrap items-center gap-x-4 gap-y-2">
        <p className="text-sm text-gray-800 dark:text-zinc-300 leading-relaxed flex-1 min-w-[16ch]">
          this site counts readers and remembers your browser. ok?
        </p>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => answer('yes')}
            className={`${BUTTON} border border-gray-200 dark:border-zinc-800 rounded-lg text-gray-900 dark:text-zinc-100 hover:border-gray-400 dark:hover:border-zinc-600`}
          >
            agree
          </button>
          <button
            type="button"
            onClick={() => answer('no')}
            className={`${BUTTON} text-gray-500 dark:text-zinc-400 hover:text-gray-900 dark:hover:text-zinc-100`}
          >
            no thanks
          </button>
        </div>
      </div>
    </section>
  );
}
