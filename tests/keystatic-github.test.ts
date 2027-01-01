// app/api/keystatic/[...params]/route.ts with Keystatic's own handler: the
// editor's GitHub sign-in ends only in the browser that started it, and the
// cookies sign-out expires are the ones this handler sets. Only GitHub itself
// (fetch) and the passkey session are faked.
import { beforeEach, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { stub } from '@/tests/alias-hook.mjs';
import { guard } from '@/tests/fakes/auth-guard';

stub('@/lib/auth/guard', '@/tests/fakes/auth-guard');
stub('@/keystatic.config', '@/tests/fakes/keystatic-github-config');

process.env.KEYSTATIC_GITHUB_CLIENT_ID = 'client-id';
process.env.KEYSTATIC_GITHUB_CLIENT_SECRET = 'client-secret';
process.env.KEYSTATIC_SECRET = 'keystatic-secret-of-at-least-32-characters';

// Dynamic, not static: the stubs and variables have to be in place first.
const { GET, POST } = await import('@/app/api/keystatic/[...params]/route');
const { clearGitHubCookies } = await import('@/lib/auth/keystatic-github');
const { NextRequest } = await import('next/server');

const API = 'https://admin.example/api/keystatic/github';

beforeEach(() => {
  const iat = Math.floor(Date.now() / 1000);
  guard.auth = {
    ok: true,
    via: 'session',
    session: { v: 1, sub: 'admin', m: 'passkey', iat, exp: iat + 60, jti: 'a' },
  };
});

/** GitHub's token endpoint; `calls` counts the exchanges. */
function github(t: TestContext) {
  return t.mock.method(globalThis, 'fetch', async (url: string | URL) => {
    assert.equal(new URL(url).pathname, '/login/oauth/access_token');
    return Response.json({
      access_token: 'gh-access',
      expires_in: 28_800,
      refresh_token: 'gh-refresh',
      refresh_token_expires_in: 15_811_200,
      scope: '',
      token_type: 'bearer',
    });
  }).mock;
}

const get = (path: string, cookies: string[] = [], headers = {}) =>
  GET(
    new NextRequest(`${API}/${path}`, {
      headers: { cookie: cookies.join('; '), ...headers },
    })
  );

/** `name=value` of every cookie `res` sets. */
const pairs = (res: Response) => res.headers.getSetCookie().map((c) => c.split(';')[0]);
const names = (res: Response) => pairs(res).map((c) => c.slice(0, c.indexOf('=')));

const TOKENS = ['keystatic-gh-access-token', 'keystatic-gh-refresh-token'];

/** Starts a sign-in; the state GitHub gets and the cookies the browser keeps. */
async function begin(path: string, cookies: string[] = []) {
  const res = await get(path, cookies);
  assert.equal(res.status, 307);
  const to = new URL(res.headers.get('location') ?? '');
  assert.equal(to.origin + to.pathname, 'https://github.com/login/oauth/authorize');
  assert.equal(to.searchParams.get('client_id'), 'client-id');
  return { state: to.searchParams.get('state'), cookies: pairs(res) };
}

for (const [from, path, back] of [
  ['the editor’s root', 'login', '/keystatic'],
  [
    'a page of the editor',
    'login?from=branch%2Fmain%2Fcollection%2Fposts',
    '/keystatic/branch/main/collection/posts',
  ],
  ['a repository the account cannot see', 'repo-not-found', '/keystatic'],
]) {
  test(`a sign-in started from ${from} completes in the same browser`, async (t) => {
    github(t);
    const { state, cookies } = await begin(path);
    const res = await get(`oauth/callback?code=abc&state=${state}`, cookies);
    assert.equal(res.status, 307);
    assert.equal(res.headers.get('location'), back);
    assert.deepEqual(names(res), TOKENS);
  });
}

test('two tabs may sign in at once', async (t) => {
  github(t);
  const one = await begin('login');
  const two = await begin('login', one.cookies);
  const jar = [...one.cookies, ...two.cookies];
  for (const { state } of [one, two]) {
    assert.deepEqual(
      names(await get(`oauth/callback?code=a&state=${state}`, jar)),
      TOKENS
    );
  }
});

test('a callback this browser did not start signs in nobody and opens the editor', async (t) => {
  const { calls } = github(t);
  const elsewhere = await begin('login');
  const here = await begin('login');
  for (const query of [
    'code=abc',
    'code=abc&state=',
    `code=abc&state=${elsewhere.state}`,
    'code=abc&state=session',
    'code=abc&installation_id=1&setup_action=install',
  ]) {
    for (const path of ['oauth/callback', '/oauth//callback', 'oauth%2Fcallback']) {
      const url = `${path}?${query}`;
      const res = await get(url, [...here.cookies, 'ks-session=x']);
      assert.equal(res.headers.get('location'), '/keystatic', url);
      assert.deepEqual(names(res), [], url);
    }
  }
  const posted = await POST(
    new NextRequest(`${API}/oauth/callback?code=abc`, { method: 'POST' })
  );
  assert.deepEqual(names(posted), []);
  assert.equal(calls.length, 0, 'a code was exchanged');
});

test('the return from installing the app closes its tab and signs in nobody', async (t) => {
  const { calls } = github(t);
  const res = await get('oauth/callback?code=abc&state=close&setup_action=install', [], {
    'x-nonce': 'bm9uY2U=',
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /^text\/html/);
  assert.equal(
    await res.text(),
    `<script nonce="bm9uY2U=">localStorage.setItem('ks-refetch-installations', 'true');window.close();</script>`
  );
  assert.deepEqual(names(res), []);
  assert.equal(calls.length, 0);
});

test('a refusal at GitHub is still shown', async () => {
  const res = await get('oauth/callback?error=access_denied&error_description=denied');
  assert.equal(res.status, 400);
  assert.match(await res.text(), /denied/);
});

test('the token refresh works, and its cookies are the ones sign-out expires', async (t) => {
  github(t);
  const { state, cookies } = await begin('login');
  const signedIn = await get(`oauth/callback?code=abc&state=${state}`, cookies);
  const refreshed = await get('refresh-token', pairs(signedIn));
  assert.equal(refreshed.status, 200);
  assert.deepEqual(names(refreshed), TOKENS);

  // A cookie is replaced only by one of the same name, path and domain.
  const scope = (line: string) => [
    line.slice(0, line.indexOf('=')),
    ...line.split('; ').filter((part) => /^(path|domain|samesite)=/i.test(part)),
  ];
  assert.deepEqual(
    clearGitHubCookies().map((c) => scope(c).sort()),
    refreshed.headers.getSetCookie().map((c) => scope(c).sort())
  );
});
