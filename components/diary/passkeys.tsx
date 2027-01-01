'use client';

// The diary's passkeys, in the agents panel: who they are, which open the
// diary (`linked`: the data key is wrapped for them), adding another and
// removing one. Adding is two steps the owner sees: make the passkey, then
// unlock with it once so this page can wrap the data key for it. A passkey
// left unlinked by a failure shows as "not linked", with `link` and `remove`.

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DIARY_PROOF_HEADER,
  kekFromPrf,
  unwrapForPasskey,
  wrapForPasskey,
} from '@/lib/diary/crypto.mjs';
import {
  EnrollError,
  UnlockError,
  errorOf,
  passkeyEnroll,
  passkeyUnlock,
  type KeyHolder,
} from '@/lib/diary/unlock';
import { NoticeText, type Notice } from '@/components/diary/notice';
import {
  BOX_BUTTON,
  DANGER_ACTION,
  INLINE_ACTION,
  browserZone,
} from '@/components/diary/timeline';
import { when } from '@/components/diary/when';

type Passkey = {
  id: string;
  label: string;
  createdAt: number;
  lastUsedAt: number | null;
  linked: boolean;
  current: boolean;
  /** A counter regression suspended it: it opens nothing until removed. */
  suspended: boolean;
};
type PasskeysBody = { passkeys: Passkey[] };

type Listing =
  | { kind: 'loading' }
  | { kind: 'failed' }
  | { kind: 'ready'; passkeys: Passkey[]; now: number };

type Adding =
  | { kind: 'idle' }
  | { kind: 'working'; step: 'unlocking' | 'creating' | 'linking' }
  | { kind: 'done'; text: string }
  | { kind: 'notice'; notice: Notice };

const SECTION_TITLE =
  'text-sm font-medium tracking-tight text-gray-900 dark:text-zinc-100';
const SECONDARY = 'text-sm leading-relaxed text-gray-500 dark:text-zinc-400';

const STEP_TEXT = {
  unlocking: 'confirm with your passkey: adding one needs a fresh unlock.',
  creating: 'make the new passkey. when asked where to save it, choose iCloud Keychain.',
  linking: 'now confirm with the new passkey, so it can open the diary.',
} as const;

/** A notice for anything a passkey step threw. */
function noticeOf(err: unknown): Notice {
  if (err instanceof UnlockError) return err.reason;
  if (err instanceof EnrollError) {
    return err.reason === 'unlock-again' ? 'refused' : err.reason;
  }
  return 'unavailable';
}

/** The passkeys, or 'expired' when the session has ended. */
async function fetchPasskeys(): Promise<Passkey[] | 'expired'> {
  const res = await fetch('/api/diary/passkeys');
  if (res.status === 401) return 'expired';
  if (!res.ok) throw new Error(String(res.status));
  const body: PasskeysBody = await res.json();
  return body.passkeys;
}

/** A passkey unlock only to prove a recent one; its PRF output is not needed. */
async function freshUnlock(): Promise<void> {
  const unlocked = await passkeyUnlock();
  if (unlocked.prf) new Uint8Array(unlocked.prf).fill(0);
}

/**
 * Links passkey `id`: unlocks with it alone, wraps the data key under its PRF
 * output (unwrapped here from the holder, never held raw for longer) and
 * stores the wrap under the session it just minted.
 */
async function linkPasskey(
  holder: KeyHolder,
  id: string
): Promise<'linked' | 'already' | Notice> {
  const unlocked = await passkeyUnlock(id);
  if (!unlocked.prf) return unlocked.wrap ? 'already' : 'no-prf';
  const kek = await kekFromPrf(unlocked.prf);
  new Uint8Array(unlocked.prf).fill(0);
  if (unlocked.wrap) return 'already';
  const raw = await unwrapForPasskey(holder.kek, holder.wrap, holder.cid);
  try {
    const wrap = await wrapForPasskey(kek, raw, unlocked.credential);
    const res = await fetch('/api/diary/keys', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', [DIARY_PROOF_HEADER]: holder.proof },
      body: JSON.stringify({ wrap }),
    });
    if (res.ok) return 'linked';
    if (res.status === 401) return 'ended';
    if (res.status === 409 && (await errorOf(res)) === 'already linked') return 'already';
    return 'unavailable';
  } finally {
    raw.fill(0);
  }
}

export function PasskeysSection({
  holder,
  onRemoved,
  onExpired,
}: {
  holder: KeyHolder;
  /** A passkey was removed: list the agents again, as it may have connected one. */
  onRemoved: () => void;
  onExpired: () => void;
}) {
  const [listing, setListing] = useState<Listing>({ kind: 'loading' });
  const [adding, setAdding] = useState<Adding>({ kind: 'idle' });

  const reload = useCallback(
    () =>
      fetchPasskeys().then(
        (passkeys) =>
          passkeys === 'expired'
            ? onExpired()
            : setListing({ kind: 'ready', passkeys, now: Date.now() }),
        () => setListing({ kind: 'failed' })
      ),
    [onExpired]
  );

  useEffect(() => {
    void reload();
  }, [reload]);

  /** Makes the passkey; adding needs a fresh unlock: one unlock, one retry. */
  async function enroll(): Promise<string> {
    try {
      return await passkeyEnroll({ proof: holder.proof });
    } catch (err) {
      if (!(err instanceof EnrollError) || err.reason !== 'unlock-again') throw err;
    }
    setAdding({ kind: 'working', step: 'unlocking' });
    await freshUnlock();
    setAdding({ kind: 'working', step: 'creating' });
    return passkeyEnroll({ proof: holder.proof });
  }

  async function add() {
    setAdding({ kind: 'working', step: 'creating' });
    let outcome: 'linked' | 'already' | Notice;
    try {
      const id = await enroll();
      setAdding({ kind: 'working', step: 'linking' });
      // Saved from here on: whatever happens next, the list shows it.
      void reload();
      outcome = await linkPasskey(holder, id);
    } catch (err) {
      outcome = noticeOf(err);
    }
    if (outcome === 'ended') {
      onExpired();
      return;
    }
    setAdding(
      outcome === 'linked' || outcome === 'already'
        ? { kind: 'done', text: 'added. that passkey opens the diary now.' }
        : { kind: 'notice', notice: outcome }
    );
    void reload();
  }

  const working = adding.kind === 'working';

  return (
    <section aria-labelledby="agents-passkeys">
      <h2 id="agents-passkeys" className={SECTION_TITLE}>
        passkeys
      </h2>
      {listing.kind === 'loading' && (
        <p role="status" className={`mt-3 ${SECONDARY}`}>
          loading…
        </p>
      )}
      {listing.kind === 'failed' && (
        <p role="alert" className={`mt-3 ${SECONDARY}`}>
          couldn&apos;t list your passkeys. lock and unlock to try again.
        </p>
      )}
      {listing.kind === 'ready' && (
        <ul className="mt-3 divide-y divide-gray-100 dark:divide-zinc-900">
          {listing.passkeys.map((passkey) => (
            <PasskeyRow
              key={passkey.id}
              passkey={passkey}
              now={listing.now}
              holder={holder}
              onChanged={reload}
              onRemoved={onRemoved}
              onExpired={onExpired}
            />
          ))}
        </ul>
      )}
      <p className={`mt-4 ${SECONDARY}`}>
        open the diary with a passkey on another device, too. save it in iCloud Keychain
        (the Passwords app) when asked.
      </p>
      <button
        type="button"
        onClick={add}
        disabled={working}
        className={`mt-3 ${BOX_BUTTON}`}
      >
        {working ? 'waiting for passkey…' : 'add another passkey'}
      </button>
      <p aria-live="polite" className={`mt-3 ${SECONDARY}`}>
        {adding.kind === 'working' && STEP_TEXT[adding.step]}
        {adding.kind === 'done' && adding.text}
        {adding.kind === 'notice' && <NoticeText notice={adding.notice} />}
      </p>
    </section>
  );
}

type RowState =
  | { kind: 'idle' }
  | { kind: 'confirm' }
  | { kind: 'working'; action: 'remove' | 'link' }
  | { kind: 'said'; text: string }
  | { kind: 'notice'; notice: Notice };

const REMOVE_REFUSED: Record<string, string> = {
  'in use':
    "you unlocked with this passkey just now, so it can't be removed. unlock with another one first.",
  'last linked': "it's the only passkey that opens the diary. add another first.",
};

function PasskeyRow({
  passkey,
  now,
  holder,
  onChanged,
  onRemoved,
  onExpired,
}: {
  passkey: Passkey;
  now: number;
  holder: KeyHolder;
  onChanged: () => void;
  onRemoved: () => void;
  onExpired: () => void;
}) {
  const [state, setState] = useState<RowState>({ kind: 'idle' });
  const [tz] = useState(browserZone);
  const confirmButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (state.kind === 'confirm') confirmButton.current?.focus();
  }, [state.kind]);

  const remove = () =>
    fetch(`/api/diary/passkeys/${encodeURIComponent(passkey.id)}`, {
      method: 'DELETE',
      headers: { [DIARY_PROOF_HEADER]: holder.proof },
    });

  async function confirmRemove() {
    setState({ kind: 'working', action: 'remove' });
    try {
      let res = await remove();
      let error = res.ok ? null : await errorOf(res);
      // Removing needs a fresh unlock: one unlock, one retry.
      if (res.status === 401 && error === 'unlock again') {
        await freshUnlock();
        res = await remove();
        error = res.ok ? null : await errorOf(res);
      }
      if (res.status === 401) {
        onExpired();
        return;
      }
      if (res.ok || res.status === 404) {
        onChanged();
        onRemoved();
        return;
      }
      const refused = typeof error === 'string' ? REMOVE_REFUSED[error] : undefined;
      setState(
        refused
          ? { kind: 'said', text: refused }
          : { kind: 'said', text: "couldn't remove it. try again?" }
      );
      // A fresh unlock may have changed which passkey is in use.
      onChanged();
    } catch (err) {
      setState({ kind: 'notice', notice: noticeOf(err) });
    }
  }

  async function link() {
    setState({ kind: 'working', action: 'link' });
    try {
      const outcome = await linkPasskey(holder, passkey.id);
      if (outcome === 'ended') {
        onExpired();
        return;
      }
      if (outcome === 'linked' || outcome === 'already') {
        onChanged();
        return;
      }
      setState({ kind: 'notice', notice: outcome });
    } catch (err) {
      setState({ kind: 'notice', notice: noticeOf(err) });
    }
  }

  const busy = state.kind === 'working';
  const removing =
    state.kind === 'confirm' || (state.kind === 'working' && state.action === 'remove');

  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-6 py-4">
      <p className="wrap-break-word text-gray-900 dark:text-zinc-100">
        {passkey.label}
        {passkey.current && (
          <span className="text-sm text-gray-500 dark:text-zinc-400"> · in use now</span>
        )}
        {passkey.suspended ? (
          <span className="text-sm text-gray-500 dark:text-zinc-400"> · suspended</span>
        ) : (
          !passkey.linked && (
            <span className="text-sm text-gray-500 dark:text-zinc-400">
              {' '}
              · not linked
            </span>
          )
        )}
      </p>
      <span className="flex items-baseline gap-x-4">
        {!passkey.linked && !passkey.suspended && !removing && (
          <button
            type="button"
            className={INLINE_ACTION}
            disabled={busy}
            aria-label={`link ${passkey.label}`}
            onClick={link}
          >
            {busy ? 'waiting for passkey…' : 'link'}
          </button>
        )}
        {!passkey.current && !removing && (
          <button
            type="button"
            className={INLINE_ACTION}
            disabled={busy}
            aria-label={`remove ${passkey.label}`}
            onClick={() => setState({ kind: 'confirm' })}
          >
            remove
          </button>
        )}
      </span>
      <p className="col-span-2 mt-1 text-sm leading-relaxed text-gray-500 dark:text-zinc-400">
        added {when(passkey.createdAt, tz, now)} ·{' '}
        {passkey.lastUsedAt === null
          ? 'not used yet'
          : `last used ${when(passkey.lastUsedAt, tz, now)}`}
        {passkey.suspended &&
          '. its signature count went backwards, which can mean a copied key, so it opens nothing. remove it.'}
      </p>
      {removing && (
        <div
          role="group"
          aria-label={`remove ${passkey.label}`}
          className="col-span-2 mt-2 flex flex-wrap items-baseline gap-x-4 gap-y-1 text-sm text-gray-500 dark:text-zinc-400"
          onKeyDown={(e) => {
            if (e.key === 'Escape' && !busy) setState({ kind: 'idle' });
          }}
        >
          <span>
            remove it? it stops opening the diary at once. a device still open with it
            locks the next time it&apos;s opened or talks to the diary. agent links stay
            on until you turn them off.
          </span>
          <span className="flex items-baseline gap-x-4">
            <button
              ref={confirmButton}
              type="button"
              className={DANGER_ACTION}
              disabled={busy}
              onClick={confirmRemove}
            >
              {busy ? 'removing…' : 'yes, remove'}
            </button>
            <button
              type="button"
              className={INLINE_ACTION}
              disabled={busy}
              onClick={() => setState({ kind: 'idle' })}
            >
              keep
            </button>
          </span>
        </div>
      )}
      {(state.kind === 'said' || state.kind === 'notice') && (
        <p
          role="alert"
          className="col-span-2 mt-2 text-sm text-gray-500 dark:text-zinc-400"
        >
          {state.kind === 'said' ? state.text : <NoticeText notice={state.notice} />}
        </p>
      )}
    </li>
  );
}
