'use client';

// One button: mints the diary's one-time setup code (app/api/auth/diary-setup)
// and goes to the diary with it in the URL fragment.

import Link from 'next/link';
import { useState } from 'react';
import { DIARY_SETUP_PATH } from '@/lib/auth/next-param';
import { FOCUS_RING } from '@/lib/styles';

type SetupState =
  | { kind: 'idle' }
  | { kind: 'working' }
  | { kind: 'failed'; text: string; login?: boolean };

export function DiarySetup() {
  const [state, setState] = useState<SetupState>({ kind: 'idle' });

  async function start() {
    setState({ kind: 'working' });
    let res: Response;
    let url: string | null = null;
    try {
      res = await fetch('/api/auth/diary-setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      if (res.ok) {
        const body: { url: string } = await res.json();
        url = body.url;
      }
    } catch {
      setState({ kind: 'failed', text: "couldn't reach the site. try again." });
      return;
    }
    if (url) {
      // nosemgrep: javascript.browser.security.open-redirect.js-open-redirect -- the URL is the diary origin, made by the server, not from user input
      window.location.assign(url);
      return;
    }
    setState(
      res.status === 409
        ? {
            kind: 'failed',
            text: 'the diary already has a passkey. add more from inside the diary, under agents → passkeys.',
          }
        : res.status === 401
          ? { kind: 'failed', text: 'your session ended. log in again.', login: true }
          : res.status === 429
            ? { kind: 'failed', text: 'too many tries. wait a while and try again.' }
            : { kind: 'failed', text: "couldn't start the setup. try again in a moment." }
    );
  }

  return (
    <>
      <h1 className="font-medium text-2xl tracking-tight">diary passkey</h1>
      <p className="text-sm leading-relaxed text-gray-500 dark:text-zinc-400">
        the diary has its own passkey, separate from this one. this opens the diary with a
        one-time link, good for 10 minutes, where you make it.
      </p>
      <button
        type="button"
        onClick={start}
        disabled={state.kind === 'working'}
        className={`w-full border border-gray-200 dark:border-zinc-800 rounded-lg px-4 py-3 text-sm text-gray-800 dark:text-zinc-200 hover:border-gray-400 dark:hover:border-zinc-600 disabled:opacity-30 transition-colors tracking-tight ${FOCUS_RING}`}
      >
        {state.kind === 'working' ? 'opening the diary…' : 'set up the diary passkey'}
      </button>
      {state.kind === 'failed' && (
        <p role="alert" className="text-sm text-gray-500 dark:text-zinc-400">
          {state.text}{' '}
          {state.login && (
            <Link
              href={`/auth/keystatic?next=${encodeURIComponent(DIARY_SETUP_PATH)}`}
              className={`underline underline-offset-2 ${FOCUS_RING}`}
            >
              log in
            </Link>
          )}
        </p>
      )}
    </>
  );
}
