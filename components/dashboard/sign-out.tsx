'use client';

import { useState } from 'react';
import { QUIET_BUTTON } from '@/components/dashboard/styles';

/**
 * Ends every session (POST /api/auth/logout), then loads the sign-in page in
 * full: a client-side navigation would keep the router cache, so Back could
 * show a private page again without asking the server.
 */
export function SignOut() {
  const [failed, setFailed] = useState(false);

  async function signOut() {
    setFailed(false);
    try {
      const res = await fetch('/api/auth/logout', { method: 'POST' });
      if (!res.ok) throw new Error(String(res.status));
      window.location.replace('/auth/keystatic');
    } catch {
      setFailed(true);
    }
  }

  return (
    <>
      <button type="button" className={QUIET_BUTTON} onClick={signOut}>
        sign out
      </button>
      {failed && (
        <p role="alert" className="text-sm text-red-600 dark:text-red-400">
          sign out failed, try again.
        </p>
      )}
    </>
  );
}
