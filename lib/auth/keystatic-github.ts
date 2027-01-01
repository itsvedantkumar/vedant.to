/**
 * The editor's GitHub sign-in. Keystatic runs the OAuth exchange, sets the
 * cookies named here (keystatic-core-api-generic in @keystatic/core 0.6) and
 * takes a callback without a `state`; this module ties each callback to a
 * sign-in the same browser started, and expires the cookies at sign-out.
 */

import { randomBytes } from 'node:crypto';

const AUTHORIZE = 'https://github.com/login/oauth/authorize?';
const CALLBACK = 'api/keystatic/github/oauth/callback';
/** Seconds to finish signing in at GitHub. */
const STATE_TTL_SEC = 60 * 60;
/** What Keystatic makes, and withState below: 10 random bytes in hex. */
const STATE = /^[0-9a-f]{20}$/;

/** Keystatic's own cookie for a sign-in in progress; its value is the page to return to. */
const stateCookie = (state: string) => `ks-${state}`;

const secure = () => (process.env.NODE_ENV === 'production' ? '; Secure' : '');

/** Set-Cookie values that end the editor's GitHub sign-in in this browser. */
export function clearGitHubCookies(): string[] {
  return ['keystatic-gh-access-token', 'keystatic-gh-refresh-token'].map(
    (name) => `${name}=; Path=/; Max-Age=0; SameSite=Lax${secure()}`
  );
}

/**
 * `res` with a state when it sends the browser to GitHub without one, as
 * Keystatic does for a sign-in from the editor's root. Its `/` names no page,
 * so Keystatic returns to the root.
 */
export function withState(res: Response): Response {
  const location = res.headers.get('location');
  if (!location?.startsWith(AUTHORIZE)) return res;
  const url = new URL(location);
  if (url.searchParams.has('state')) return res;
  const state = randomBytes(10).toString('hex');
  url.searchParams.set('state', state);
  res.headers.set('Location', url.href);
  res.headers.append(
    'Set-Cookie',
    `${stateCookie(state)}=/; Path=/; Max-Age=${STATE_TTL_SEC}; HttpOnly; SameSite=Lax${secure()}`
  );
  return res;
}

/**
 * The answer to a callback that carries a code but belongs to no sign-in this
 * browser started, or null for every other request. The code is never used: a
 * browser already signed in goes on as itself, any other starts a sign-in from
 * the editor.
 */
export function refusedCallback(req: {
  url: string;
  headers: { get(name: string): string | null };
  cookies: { has(name: string): boolean };
}): Response | null {
  const { pathname, searchParams } = new URL(req.url);
  // As Keystatic reads it: decoded, empty segments dropped.
  const path = decodeURIComponent(pathname).split('/').filter(Boolean).join('/');
  if (path !== CALLBACK || !searchParams.has('code')) return null;

  const state = searchParams.get('state') ?? '';
  // Back from installing the app in a tab the editor opened. The installation
  // widens the sign-in the editor already has, so the tab only has to say so
  // and close, as Keystatic's own answer does.
  if (state === 'close') {
    const nonce = req.headers.get('x-nonce') ?? '';
    const attr = /^[A-Za-z0-9+/=]+$/.test(nonce) ? ` nonce="${nonce}"` : '';
    return new Response(
      `<script${attr}>localStorage.setItem('ks-refetch-installations', 'true');window.close();</script>`,
      { headers: { 'Content-Type': 'text/html' } }
    );
  }
  if (STATE.test(state) && req.cookies.has(stateCookie(state))) return null;
  return new Response(null, { status: 307, headers: { Location: '/keystatic' } });
}
