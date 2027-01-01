// app/auth/keystatic/enroll/page.tsx: what the device page says when a sign-out
// fails. No DOM here: the page's hooks run on a minimal dispatcher, and its
// buttons are found in the element tree it returns.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import EnrollPage from '@/app/auth/keystatic/enroll/page';

type Element = { type: unknown; props: Record<string, unknown> };

const internals = (
  React as unknown as Record<
    '__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE',
    { H: unknown }
  >
).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;

/** The page with state kept between renders; effects run after the first. */
function mounted() {
  const state: unknown[] = [];
  const effects: (() => void)[] = [];
  const render = (): Element[] => {
    let slot = 0;
    const before = internals.H;
    internals.H = {
      useState(initial: unknown) {
        const at = slot++;
        if (!(at in state)) state[at] = initial;
        return [state[at], (value: unknown) => (state[at] = value)];
      },
      useCallback: (fn: unknown) => fn,
      useEffect: (run: () => void) => effects.push(run),
    };
    try {
      return elements(EnrollPage());
    } finally {
      internals.H = before;
    }
  };
  render();
  effects[0]();
  return render;
}

/** Every element of a tree, parents first. */
function elements(node: unknown): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (typeof node !== 'object' || node === null || !('props' in node)) return [];
  const element = node as Element;
  return [element, ...elements(element.props.children)];
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

test('the device page shows a sign-out that failed and keeps its button for a retry', async (t) => {
  let status = 503;
  let sessionActive = true;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === '/api/auth/logout') {
      if (status === 200) sessionActive = false;
      return Response.json({}, { status });
    }
    if (url === '/api/auth/webauthn/credentials') {
      return Response.json({ credentials: [] });
    }
    return Response.json({
      configured: true,
      passkeysAvailable: true,
      enrolledCount: 1,
      sessionActive,
      canEnroll: false,
    });
  });
  const render = mounted();
  await settle();
  const logOut = () => render().find((e) => e.props.children === 'log out');
  const alert = () => render().find((e) => e.props.role === 'alert')?.props.children;

  assert.ok(logOut(), 'no log out button');
  (logOut()!.props.onClick as () => void)();
  await settle();
  assert.equal(alert(), 'log out failed, try again.');
  assert.ok(logOut(), 'nothing left to retry with');

  status = 200;
  (logOut()!.props.onClick as () => void)();
  await settle();
  assert.equal(alert(), undefined);
  assert.equal(logOut(), undefined);
});
