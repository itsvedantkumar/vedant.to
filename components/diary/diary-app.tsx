'use client';

// The whole diary page (docs/diary.md). Locked, it is one button. Unlocked,
// it holds the data key in memory only, as a non-extractable CryptoKey that
// a reload, a closed tab or 15 idle minutes throws away. Agents write the
// entries; this page reads them, deletes them, records videos (/record) and
// connects agents. Opened with a one-time `#setup=<code>` from the CMS, it
// first makes the diary's own passkey.

import { browserSupportsWebAuthn } from '@simplewebauthn/browser';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { NoticeText, isErrorNotice, type Notice } from '@/components/diary/notice';
import {
  importDataKey,
  kekFromPrf,
  manageProof,
  manageProofHash,
  newDataKeyBytes,
  unwrapForPasskey,
  wrapForPasskey,
  wrapForRecovery,
} from '@/lib/diary/crypto.mjs';
import { IDLE_CHECK_MS, idleExpired } from '@/lib/diary/idle';
import { RECOVERY_PUBLIC_KEY } from '@/lib/diary/recovery-public-key.mjs';
import {
  EnrollError,
  UnlockError,
  passkeyEnroll,
  passkeyUnlock,
  postLock,
  sessionEnded,
  readSetupFragment,
  type KeyHolder,
  type Unlocked,
} from '@/lib/diary/unlock';
import { FOCUS_RING } from '@/lib/styles';
import { AgentsPanel } from '@/components/diary/agents';
import { Recorder } from '@/components/diary/recorder';
import { forgetLinks } from '@/components/diary/sealed';
import { QUIET_BUTTON, Timeline } from '@/components/diary/timeline';
import type { Take } from '@/lib/diary/video';

type View = 'timeline' | 'agents' | 'record';

type State =
  | { phase: 'locked'; notice?: Notice }
  | { phase: 'enrolling' }
  /** `confirming`: the passkey was just made; this unlock is its first use. */
  | { phase: 'unlocking'; confirming: boolean }
  | {
      phase: 'open';
      key: CryptoKey;
      holder: KeyHolder;
      view: View;
      /** The agents view opened from the empty diary: straight to connecting. */
      connect: boolean;
    };

type Opened =
  { ok: true; key: CryptoKey; holder: KeyHolder } | { ok: false; notice: Notice };

/**
 * The setup code in this page's URL fragment, read once per page load. The
 * page removes the fragment from the address bar as soon as it has it; this
 * keeps the code for the setup screen.
 */
let fragmentCode: string | null | undefined;
function setupCodeSnapshot(): string | null {
  if (fragmentCode === undefined) fragmentCode = readSetupFragment(window.location.hash);
  return fragmentCode;
}
const noSubscription = () => () => {};

async function postJson(path: string, body: unknown): Promise<Response> {
  return fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/**
 * The data key from a fresh unlock: creates the diary on its first unlock,
 * unwraps this passkey's copy otherwise. The manage proof is derived from the
 * raw key before it is zeroed. Throws on a network or crypto failure; the
 * caller turns that into a notice.
 */
async function dataKeyFrom(unlocked: Unlocked, prf: ArrayBuffer): Promise<Opened> {
  const kek = await kekFromPrf(prf);
  const cid = unlocked.credential;

  if (!unlocked.initialized) {
    const raw = newDataKeyBytes();
    try {
      const wrap = await wrapForPasskey(kek, raw, cid);
      const recovery = await wrapForRecovery(RECOVERY_PUBLIC_KEY, raw);
      const proof = await manageProof(raw);
      const manage = await manageProofHash(proof);
      const res = await postJson('/api/diary/init', { wrap, recovery, manage });
      // 409: another tab created it a moment ago; unlocking again picks it up.
      if (!res.ok) return { ok: false, notice: 'unavailable' };
      return {
        ok: true,
        key: await importDataKey(raw),
        holder: { kek, wrap, cid, proof },
      };
    } finally {
      raw.fill(0);
    }
  }

  if (!unlocked.wrap) return { ok: false, notice: 'not-linked' };
  let raw: Uint8Array<ArrayBuffer>;
  try {
    raw = await unwrapForPasskey(kek, unlocked.wrap, cid);
  } catch {
    return { ok: false, notice: 'wrong-key' };
  }
  try {
    return {
      ok: true,
      key: await importDataKey(raw),
      holder: { kek, wrap: unlocked.wrap, cid, proof: await manageProof(raw) },
    };
  } finally {
    raw.fill(0);
  }
}

/**
 * Turns a passkey unlock into the data key. `credential` offers that one
 * passkey alone. Every failure ends the session it just opened and says why.
 */
async function openDiary(credential?: string): Promise<Opened> {
  let unlocked;
  try {
    unlocked = await passkeyUnlock(credential);
  } catch (err) {
    return { ok: false, notice: err instanceof UnlockError ? err.reason : 'unavailable' };
  }
  let opened: Opened;
  if (!unlocked.prf) {
    // Before the diary exists the way out is a fresh setup from the CMS.
    opened = { ok: false, notice: unlocked.initialized ? 'no-prf' : 'no-prf-first' };
  } else {
    try {
      opened = await dataKeyFrom(unlocked, unlocked.prf);
    } catch {
      opened = { ok: false, notice: 'unavailable' };
    } finally {
      new Uint8Array(unlocked.prf).fill(0);
    }
  }
  if (!opened.ok) postLock();
  return opened;
}

const BIG_BUTTON = `border border-gray-200 dark:border-zinc-800 rounded-lg px-6 py-3 text-sm text-gray-800 dark:text-zinc-200 hover:border-gray-400 dark:hover:border-zinc-600 disabled:opacity-40 transition-colors tracking-tight ${FOCUS_RING}`;
const STATUS_TEXT =
  'max-w-[40ch] text-center text-sm leading-relaxed text-gray-500 dark:text-zinc-400';

export function DiaryApp({ start = 'timeline' }: { start?: 'timeline' | 'record' }) {
  const [state, setState] = useState<State>({ phase: 'locked' });
  /**
   * A recording not yet saved. Outside `state` so a lock keeps it: after the
   * next unlock the record screen opens on it.
   */
  const [take, setTake] = useState<Take | null>(null);
  const heldTake = useRef<Take | null>(null);
  /** The view the address shows (/record or /): an unlock reopens it. */
  const address = useRef(start);
  const setupCode = useSyncExternalStore(noSubscription, setupCodeSnapshot, () => null);
  /** The setup code was used, or turned out not to work: back to unlocking. */
  const [setupOver, setSetupOver] = useState(false);
  const lastActivity = useRef(0);
  /** The record screen is counting down, recording or saving: no idle lock then. */
  const recordBusy = useRef(false);
  const mainButton = useRef<HTMLButtonElement>(null);

  // Fragments never reach a server or a log, but the address bar, history
  // and a shared screen do: the code leaves the URL at once.
  useEffect(() => {
    if (setupCode) {
      history.replaceState(history.state, '', location.pathname + location.search);
    }
  }, [setupCode]);

  const lock = useCallback((notice?: Notice) => {
    setState({ phase: 'locked', notice });
    forgetLinks();
    postLock();
  }, []);

  const expired = useCallback(() => lock('ended'), [lock]);

  const holdTake = useCallback((next: Take) => {
    heldTake.current = next;
    setTake(next);
  }, []);

  /** `done` was saved or discarded; a newer take held since stays. */
  const dropTake = useCallback((done: Take) => {
    if (heldTake.current !== done) return;
    heldTake.current = null;
    setTake(null);
  }, []);

  /** Shows `view` and puts its address in the bar, without a navigation. */
  const show = useCallback((view: View, connect = false) => {
    address.current = view === 'record' ? 'record' : 'timeline';
    window.history.replaceState(null, '', view === 'record' ? '/record' : '/');
    setState((s) => (s.phase === 'open' ? { ...s, view, connect } : s));
  }, []);

  const leaveRecord = useCallback(() => show('timeline'), [show]);
  /** The idle clock restarts when the record screen stops being busy. */
  const markBusy = useCallback((busy: boolean) => {
    recordBusy.current = busy;
    lastActivity.current = Date.now();
  }, []);

  const open = useCallback(async (credential?: string) => {
    const opened = await openDiary(credential);
    if (!opened.ok) {
      setState({ phase: 'locked', notice: opened.notice });
      return;
    }
    lastActivity.current = Date.now();
    const view = heldTake.current ? 'record' : address.current;
    if (view !== address.current) {
      address.current = view;
      window.history.replaceState(null, '', '/record');
    }
    setState({
      phase: 'open',
      key: opened.key,
      holder: opened.holder,
      view,
      connect: false,
    });
  }, []);

  const unlock = useCallback(async () => {
    if (!browserSupportsWebAuthn()) {
      setState({ phase: 'locked', notice: 'unsupported' });
      return;
    }
    setState({ phase: 'unlocking', confirming: false });
    await open();
  }, [open]);

  const createPasskey = useCallback(
    async (code: string) => {
      if (!browserSupportsWebAuthn()) {
        setState({ phase: 'locked', notice: 'unsupported' });
        return;
      }
      setState({ phase: 'enrolling' });
      let credential: string;
      try {
        credential = await passkeyEnroll({ setup: code });
      } catch (err) {
        const reason = err instanceof EnrollError ? err.reason : 'unavailable';
        // A code that no longer works ends the setup; anything else may be tried again.
        if (reason === 'setup-expired' || reason === 'setup-used') setSetupOver(true);
        setState({
          phase: 'locked',
          notice: reason === 'unlock-again' ? 'refused' : reason,
        });
        return;
      }
      setSetupOver(true);
      // The first unlock with the new passkey creates the diary.
      setState({ phase: 'unlocking', confirming: true });
      await open(credential);
    },
    [open]
  );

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
      if (!recordBusy.current && idleExpired(lastActivity.current, Date.now()))
        lock('idle');
    };
    const timer = window.setInterval(check, IDLE_CHECK_MS);
    // Coming back to the page also asks the server, so a session ended
    // elsewhere (its passkey removed) locks here before anything is typed.
    let live = true;
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      check();
      void sessionEnded().then((ended) => {
        if (ended && live) lock('ended');
      });
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      live = false;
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

  // A recording not yet saved is lost with the page: leaving asks first,
  // locked or not.
  const holding = take !== null;
  useEffect(() => {
    if (!holding) return;
    const ask = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, [holding]);

  const settingUp = setupCode !== null && !setupOver;

  useEffect(() => {
    if (state.phase === 'locked') mainButton.current?.focus();
  }, [state.phase, settingUp]);

  if (state.phase !== 'open') {
    const notice = state.phase === 'locked' ? state.notice : undefined;
    const busy = state.phase !== 'locked';
    return (
      <main className="min-h-screen flex flex-col items-center justify-center gap-6 p-8">
        {settingUp && setupCode ? (
          <>
            <button
              ref={mainButton}
              type="button"
              onClick={() => createPasskey(setupCode)}
              disabled={busy}
              className={BIG_BUTTON}
            >
              {busy ? 'waiting for passkey…' : 'create your diary passkey'}
            </button>
            <p className={STATUS_TEXT}>
              the diary gets its own passkey. when asked where to save it, choose iCloud
              Keychain (the Passwords app): it&apos;s what can encrypt your diary.
            </p>
          </>
        ) : (
          <button
            ref={mainButton}
            type="button"
            onClick={unlock}
            disabled={busy}
            aria-label="unlock the diary with your passkey"
            className={BIG_BUTTON}
          >
            {busy ? 'waiting for passkey…' : 'unlock →'}
          </button>
        )}
        {state.phase === 'unlocking' && state.confirming && (
          <p role="status" className={STATUS_TEXT}>
            passkey saved. confirm with it once more to open your diary.
          </p>
        )}
        {notice && (
          <p role={isErrorNotice(notice) ? 'alert' : 'status'} className={STATUS_TEXT}>
            <NoticeText notice={notice} />
          </p>
        )}
        {take && (
          <p role="status" className={STATUS_TEXT}>
            a recording is waiting. unlock to finish saving it.
          </p>
        )}
      </main>
    );
  }

  if (state.view === 'record') {
    return (
      <Recorder
        dataKey={state.key}
        proof={state.holder.proof}
        take={take}
        onTake={holdTake}
        onDrop={dropTake}
        onSaved={leaveRecord}
        onLeave={leaveRecord}
        onLock={() => lock()}
        onExpired={expired}
        onBusy={markBusy}
      />
    );
  }

  return (
    <main className="mx-auto max-w-[60ch] px-6 pt-10 pb-24 sm:pt-16">
      <header className="mb-10 flex items-baseline justify-between gap-4">
        <h1 className="text-2xl font-medium tracking-tight text-gray-900 dark:text-zinc-100">
          {state.view === 'agents' ? 'agents' : 'diary'}
        </h1>
        <nav aria-label="diary" className="-mr-2 flex shrink-0 gap-1">
          {state.view === 'timeline' ? (
            <>
              <button
                type="button"
                className={QUIET_BUTTON}
                onClick={() => show('record')}
              >
                record
              </button>
              <button
                type="button"
                className={QUIET_BUTTON}
                onClick={() => show('agents')}
              >
                agents
              </button>
            </>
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
        <Timeline
          dataKey={state.key}
          proof={state.holder.proof}
          onConnect={() => show('agents', true)}
          onExpired={expired}
        />
      ) : (
        <AgentsPanel
          holder={state.holder}
          startConnecting={state.connect}
          onExpired={expired}
        />
      )}
    </main>
  );
}
