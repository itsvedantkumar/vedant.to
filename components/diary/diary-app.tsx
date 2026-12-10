'use client';

// The whole diary page (docs/diary.md). Locked, it is one button. Unlocked,
// it holds the data key in memory only, as a non-extractable CryptoKey that
// a reload, a closed tab or 15 idle minutes throws away. Agents write the
// entries; this page reads them, deletes them, and connects agents.

import { browserSupportsWebAuthn } from '@simplewebauthn/browser';
import { useCallback, useEffect, useRef, useState } from 'react';
import { NoticeText, isErrorNotice, type Notice } from '@/components/diary/notice';
import {
  importDataKey,
  kekFromPrf,
  newDataKeyBytes,
  unwrapForPasskey,
  wrapForPasskey,
  wrapForRecovery,
} from '@/lib/diary/crypto.mjs';
import { IDLE_CHECK_MS, idleExpired } from '@/lib/diary/idle';
import { RECOVERY_PUBLIC_KEY } from '@/lib/diary/recovery-public-key.mjs';
import { passkeyUnlock, postLock, UnlockError, type KeyHolder } from '@/lib/diary/unlock';
import { FOCUS_RING } from '@/lib/styles';
import { AgentsPanel } from '@/components/diary/agents';
import { QUIET_BUTTON, Timeline } from '@/components/diary/timeline';

type State =
  | { phase: 'locked'; notice?: Notice }
  | { phase: 'unlocking' }
  | {
      phase: 'open';
      key: CryptoKey;
      holder: KeyHolder;
      view: 'timeline' | 'agents';
      /** The agents view opened from the empty diary: straight to connecting. */
      connect: boolean;
    };

async function postJson(path: string, body: unknown): Promise<Response> {
  return fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/**
 * Turns a fresh passkey unlock into the data key: creates the diary on its
 * first unlock, unwraps this passkey's copy otherwise. Every failure ends the
 * session it just opened and says why.
 */
async function openDiary(): Promise<
  { ok: true; key: CryptoKey; holder: KeyHolder } | { ok: false; notice: Notice }
> {
  let unlocked;
  try {
    unlocked = await passkeyUnlock();
  } catch (err) {
    return { ok: false, notice: err instanceof UnlockError ? err.reason : 'unavailable' };
  }
  const fail = (notice: Notice) => {
    postLock();
    return { ok: false as const, notice };
  };
  if (!unlocked.prf) return fail('no-prf');

  const kek = await kekFromPrf(unlocked.prf);
  new Uint8Array(unlocked.prf).fill(0);
  const cid = unlocked.credential;

  if (!unlocked.initialized) {
    const raw = newDataKeyBytes();
    try {
      const wrap = await wrapForPasskey(kek, raw, cid);
      const recovery = await wrapForRecovery(RECOVERY_PUBLIC_KEY, raw);
      const res = await postJson('/api/diary/init', { wrap, recovery });
      // 409: another tab created it a moment ago; unlocking again picks it up.
      if (!res.ok) return fail('unavailable');
      return { ok: true, key: await importDataKey(raw), holder: { kek, wrap, cid } };
    } finally {
      raw.fill(0);
    }
  }

  if (!unlocked.wrap) return fail('not-linked');
  let raw: Uint8Array<ArrayBuffer>;
  try {
    raw = await unwrapForPasskey(kek, unlocked.wrap, cid);
  } catch {
    return fail('wrong-key');
  }
  try {
    return {
      ok: true,
      key: await importDataKey(raw),
      holder: { kek, wrap: unlocked.wrap, cid },
    };
  } finally {
    raw.fill(0);
  }
}

export function DiaryApp() {
  const [state, setState] = useState<State>({ phase: 'locked' });
  const lastActivity = useRef(0);
  const unlockButton = useRef<HTMLButtonElement>(null);

  const lock = useCallback((notice?: Notice) => {
    setState({ phase: 'locked', notice });
    postLock();
  }, []);

  const unlock = useCallback(async () => {
    if (!browserSupportsWebAuthn()) {
      setState({ phase: 'locked', notice: 'unsupported' });
      return;
    }
    setState({ phase: 'unlocking' });
    const opened = await openDiary();
    if (!opened.ok) {
      setState({ phase: 'locked', notice: opened.notice });
      return;
    }
    lastActivity.current = Date.now();
    setState({
      phase: 'open',
      key: opened.key,
      holder: opened.holder,
      view: 'timeline',
      connect: false,
    });
  }, []);

  const isOpen = state.phase === 'open';

  // Idle lock: any key, click, scroll or touch counts as activity.
  useEffect(() => {
    if (!isOpen) return;
    const touch = () => {
      lastActivity.current = Date.now();
    };
    const events = ['keydown', 'pointerdown', 'wheel', 'touchstart', 'input'] as const;
    for (const e of events)
      window.addEventListener(e, touch, { capture: true, passive: true });

    const check = () => {
      if (idleExpired(lastActivity.current, Date.now())) lock('idle');
    };
    const timer = window.setInterval(check, IDLE_CHECK_MS);
    const onVisible = () => {
      if (document.visibilityState === 'visible') check();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      for (const e of events) window.removeEventListener(e, touch, { capture: true });
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [isOpen, lock]);

  // A page restored from the back/forward cache comes back locked.
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) lock();
    };
    window.addEventListener('pageshow', onShow);
    return () => window.removeEventListener('pageshow', onShow);
  }, [lock]);

  // Closing the tab ends the session too (the key dies with the page anyway).
  useEffect(() => {
    if (!isOpen) return;
    const onHide = () => postLock();
    window.addEventListener('pagehide', onHide);
    return () => window.removeEventListener('pagehide', onHide);
  }, [isOpen]);

  useEffect(() => {
    if (state.phase === 'locked') unlockButton.current?.focus();
  }, [state.phase]);

  if (state.phase !== 'open') {
    const notice = state.phase === 'locked' ? state.notice : undefined;
    return (
      <main className="min-h-screen flex flex-col items-center justify-center gap-6 p-8">
        <button
          ref={unlockButton}
          type="button"
          onClick={unlock}
          disabled={state.phase === 'unlocking'}
          aria-label="unlock the diary with your passkey"
          className={`border border-gray-200 dark:border-zinc-800 rounded-lg px-6 py-3 text-sm text-gray-800 dark:text-zinc-200 hover:border-gray-400 dark:hover:border-zinc-600 disabled:opacity-40 transition-colors tracking-tight ${FOCUS_RING}`}
        >
          {state.phase === 'unlocking' ? 'waiting for passkey…' : 'unlock →'}
        </button>
        {notice && (
          <p
            role={isErrorNotice(notice) ? 'alert' : 'status'}
            className="max-w-[40ch] text-center text-sm leading-relaxed text-gray-500 dark:text-zinc-400"
          >
            <NoticeText notice={notice} />
          </p>
        )}
      </main>
    );
  }

  const show = (view: 'timeline' | 'agents', connect = false) =>
    setState({ ...state, view, connect });

  return (
    <main className="mx-auto max-w-[60ch] px-6 pt-10 pb-24 sm:pt-16">
      <header className="mb-10 flex items-baseline justify-between gap-4">
        <h1 className="text-2xl font-medium tracking-tight text-gray-900 dark:text-zinc-100">
          {state.view === 'agents' ? 'agents' : 'diary'}
        </h1>
        <nav aria-label="diary" className="-mr-2 flex shrink-0 gap-1">
          {state.view === 'timeline' ? (
            <button type="button" className={QUIET_BUTTON} onClick={() => show('agents')}>
              agents
            </button>
          ) : (
            <button
              type="button"
              className={QUIET_BUTTON}
              onClick={() => show('timeline')}
            >
              diary
            </button>
          )}
          <button type="button" className={QUIET_BUTTON} onClick={() => lock()}>
            lock
          </button>
        </nav>
      </header>
      {state.view === 'timeline' ? (
        <Timeline dataKey={state.key} onConnect={() => show('agents', true)} />
      ) : (
        <AgentsPanel holder={state.holder} startConnecting={state.connect} />
      )}
    </main>
  );
}
