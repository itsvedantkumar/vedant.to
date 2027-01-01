'use client';

import { startRegistration, browserSupportsWebAuthn } from '@simplewebauthn/browser';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { ENROLL_PATH } from '@/lib/auth/next-param';
import { formatDate } from '@/lib/date';
import { FOCUS_RING, TEXT_LINK } from '@/lib/styles';

type Status = {
  configured: boolean;
  passkeysAvailable: boolean;
  enrolledCount: number | null;
  sessionActive: boolean;
  canEnroll: boolean;
};

type Credential = {
  id: string;
  shortId: string;
  label: string;
  deviceType: string;
  backedUp: boolean;
  createdAt: number;
  lastUsedAt: number | null;
  suspended: boolean;
};

const SIGN_IN = `/auth/keystatic?next=${encodeURIComponent(ENROLL_PATH)}`;
const JSON_HEADERS = { 'Content-Type': 'application/json' };

function when(ts: number | null): string {
  if (!ts) return 'never';
  return formatDate(new Date(ts).toISOString(), 'short');
}

export default function EnrollPage() {
  const [status, setStatus] = useState<Status | null>(null);
  const [credentials, setCredentials] = useState<Credential[] | null>(null);
  const [label, setLabel] = useState('');
  const [token, setToken] = useState('');
  const [state, setState] = useState<'idle' | 'sending' | 'error'>('idle');
  const [error, setError] = useState('');
  const [supported, setSupported] = useState(true);

  const loadCredentials = useCallback(async () => {
    const res = await fetch('/api/auth/webauthn/credentials');
    if (!res.ok) {
      setCredentials(null);
      return;
    }
    const data = (await res.json()) as { credentials: Credential[] };
    setCredentials(data.credentials);
  }, []);

  const refresh = useCallback(async () => {
    const res = await fetch('/api/auth/status');
    const data = (await res.json()) as Status;
    setStatus(data);
    if (data.sessionActive) await loadCredentials();
  }, [loadCredentials]);

  useEffect(() => {
    // Default state assumes support so SSR/first-paint markup matches; this
    // effect corrects it post-hydration without triggering a mismatch.
    // eslint-disable-next-line react-hooks/set-state-in-effect -- deliberate post-hydration correction, see comment above
    setSupported(browserSupportsWebAuthn());
    refresh().catch(() => setStatus(null));
  }, [refresh]);

  async function addDevice(e: React.FormEvent) {
    e.preventDefault();
    setState('sending');
    setError('');
    // A token replaces the session for both calls; without one the session
    // cookie authorises them.
    const headers = token ? { ...JSON_HEADERS, 'x-enroll-token': token } : JSON_HEADERS;
    try {
      const optionsRes = await fetch('/api/auth/webauthn/register/options', {
        method: 'POST',
        headers,
        body: '{}',
      });
      if (!optionsRes.ok) throw new Error((await optionsRes.json()).error ?? 'failed');
      const optionsJSON = await optionsRes.json();

      const attestation = await startRegistration({ optionsJSON });

      const verifyRes = await fetch('/api/auth/webauthn/register/verify', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          response: attestation,
          label: label.trim() || 'unnamed device',
        }),
      });
      if (!verifyRes.ok) throw new Error((await verifyRes.json()).error ?? 'failed');

      setLabel('');
      setToken('');
      setState('idle');
      await refresh();
    } catch (err) {
      setState('error');
      if (err instanceof Error && err.name === 'InvalidStateError') {
        setError('this device is already enrolled.');
      } else {
        setError(err instanceof Error ? err.message : 'could not enroll');
      }
      // The sign-in may have become too old since the page loaded.
      refresh().catch(() => {});
    }
  }

  async function revoke(id: string) {
    setError('');
    try {
      const res = await fetch(
        `/api/auth/webauthn/credentials?id=${encodeURIComponent(id)}`,
        {
          method: 'DELETE',
        }
      );
      if (!res.ok) {
        setState('error');
        setError((await res.json()).error ?? 'could not remove');
        refresh().catch(() => {});
        return;
      }
      await refresh();
    } catch (err) {
      setState('error');
      setError(err instanceof Error ? err.message : 'could not remove');
    }
  }

  async function logout() {
    setError('');
    try {
      const res = await fetch('/api/auth/logout', {
        method: 'POST',
        headers: JSON_HEADERS,
      });
      if (!res.ok) throw new Error('log out failed, try again.');
      setState('idle');
      await refresh();
      setCredentials(null);
    } catch (err) {
      setState('error');
      setError(err instanceof Error ? err.message : 'could not log out');
    }
  }

  return (
    <>
      <h1 className="font-medium text-2xl tracking-tight">passkeys</h1>

      {status && !status.passkeysAvailable && (
        <p className="text-sm text-red-600 dark:text-red-400">
          passkeys are unavailable — Upstash Redis is not configured.
        </p>
      )}
      {!supported && (
        <p className="text-sm text-red-600 dark:text-red-400">
          this browser does not support passkeys.
        </p>
      )}

      {credentials && credentials.length > 0 && (
        <ul className="flex flex-col gap-3">
          {credentials.map((c) => (
            <li
              key={c.id}
              className="flex items-start justify-between gap-4 border-b border-gray-100 dark:border-zinc-800 pb-3"
            >
              <div className="min-w-0">
                <p className="text-sm text-gray-800 dark:text-zinc-200 truncate">
                  {c.label}
                  {c.suspended && (
                    <span className="text-red-600 dark:text-red-400"> · suspended</span>
                  )}
                </p>
                <p className="text-xs text-gray-500 dark:text-zinc-400">
                  {c.deviceType === 'multiDevice' ? 'synced' : 'this device only'} · added{' '}
                  {when(c.createdAt)} · last used {when(c.lastUsedAt)}
                </p>
              </div>
              <button
                type="button"
                onClick={() => revoke(c.id)}
                className={`text-xs text-gray-500 dark:text-zinc-400 hover:text-red-600 dark:hover:text-red-400 transition-colors shrink-0 ${FOCUS_RING}`}
              >
                remove
              </button>
            </li>
          ))}
        </ul>
      )}

      {status && !status.canEnroll && (
        <p className="text-sm text-gray-500 dark:text-zinc-400">
          {status.enrolledCount === 0 ? (
            'no passkey exists yet: the first device needs the enroll token.'
          ) : status.sessionActive && status.enrolledCount !== null ? (
            <>
              adding or removing a device needs a sign-in from the last 5 minutes.{' '}
              <Link href={SIGN_IN} className={TEXT_LINK}>
                sign in again
              </Link>
              , or enter the enroll token to add one.
            </>
          ) : (
            <>
              adding a device needs an existing passkey.{' '}
              <Link href={SIGN_IN} className={TEXT_LINK}>
                unlock with a passkey
              </Link>
              , then come back — or enter the enroll token.
            </>
          )}
        </p>
      )}

      <form onSubmit={addDevice} className="flex flex-col gap-4">
        {status && !status.canEnroll && (
          <input
            type="password"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder="enroll token"
            aria-label="enroll token"
            autoComplete="off"
            className={`w-full bg-transparent border-b border-gray-200 dark:border-zinc-800 pb-2 text-sm text-gray-800 dark:text-zinc-200 placeholder:text-gray-500 dark:placeholder:text-zinc-400 focus:border-gray-400 dark:focus:border-zinc-600 transition-colors ${FOCUS_RING}`}
          />
        )}
        <input
          type="text"
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          placeholder="device name (e.g. macbook touch id)"
          aria-label="device name"
          maxLength={64}
          className={`w-full bg-transparent border-b border-gray-200 dark:border-zinc-800 pb-2 text-sm text-gray-800 dark:text-zinc-200 placeholder:text-gray-500 dark:placeholder:text-zinc-400 focus:border-gray-400 dark:focus:border-zinc-600 transition-colors ${FOCUS_RING}`}
        />
        <button
          type="submit"
          disabled={
            state === 'sending' ||
            !supported ||
            !status?.passkeysAvailable ||
            (!status?.canEnroll && !token)
          }
          className={`self-end text-sm text-gray-500 dark:text-zinc-400 hover:text-gray-900 dark:hover:text-zinc-100 disabled:opacity-30 transition-colors tracking-tight ${FOCUS_RING}`}
        >
          {state === 'sending' ? 'waiting...' : 'add this device →'}
        </button>
      </form>

      {state === 'error' && (
        <p role="alert" className="text-xs text-red-600 dark:text-red-400">
          {error}
        </p>
      )}

      <p className="flex gap-4 text-xs text-gray-500 dark:text-zinc-400">
        <Link
          href="/keystatic"
          className={`hover:text-blue-600 dark:hover:text-blue-400 transition-colors ${FOCUS_RING}`}
        >
          keystatic
        </Link>
        {status?.sessionActive && (
          <button
            type="button"
            onClick={logout}
            className={`hover:text-blue-600 dark:hover:text-blue-400 transition-colors ${FOCUS_RING}`}
          >
            log out
          </button>
        )}
      </p>
    </>
  );
}
