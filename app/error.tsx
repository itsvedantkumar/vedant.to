'use client';

import { useEffect } from 'react';
import { FOCUS_RING } from '@/lib/styles';

export default function Error({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error('[app-error]', error.digest ?? error.message);
  }, [error]);

  return (
    <div className="py-16">
      <p className="text-gray-500 dark:text-zinc-400 text-sm mb-4">
        something went wrong.
      </p>
      <button
        onClick={reset}
        className={`text-sm text-gray-500 dark:text-zinc-400 hover:text-gray-900 dark:hover:text-zinc-100 transition-colors ${FOCUS_RING}`}
      >
        try again
      </button>
    </div>
  );
}
