// Covers app/keystatic/[[...params]]/page.tsx: the editor page checks the
// session itself, because some spellings of its URL reach it without passing
// the proxy's gate (Vercel routes `/keystatic/../x` and `/keystatic/...rsc`
// here while the proxy sees another, already normalised path).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { stub } from '@/tests/alias-hook.mjs';
import { session } from '@/tests/fakes/analytics-session';

stub('@/lib/dashboard/session', '@/tests/fakes/analytics-session');
stub('@/app/keystatic/[[...params]]/keystatic-app', '@/tests/fakes/keystatic-app');
// Dynamic, not static: the stubs have to be in place before the page loads.
const { default: KeystaticPage } = await import('@/app/keystatic/[[...params]]/page');

test('signed out: the editor page sends to sign-in and renders nothing', async () => {
  session.signedIn = false;
  await assert.rejects(KeystaticPage(), /redirect to sign-in from \/keystatic/);
});

test('signed in: the editor page renders the editor', async () => {
  session.signedIn = true;
  assert.match(renderToStaticMarkup(await KeystaticPage()), /keystatic editor/);
});
