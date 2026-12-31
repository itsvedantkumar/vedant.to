// Covers lib/diary/unlock.ts and lib/diary/idle.ts: the PRF output is read
// from the assertion and never sent with it, a registration sends only
// whether PRF is enabled, refusals read as what the page says, and the idle
// rule locks at 15 minutes, not before.
import { mock, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type {
  AuthenticationResponseJSON,
  RegistrationResponseJSON,
} from '@simplewebauthn/browser';
import { IDLE_CHECK_MS, IDLE_LOCK_MS, idleExpired, watchIdle } from '@/lib/diary/idle';
import {
  enrollFailure,
  prfOutput,
  readSetupFragment,
  sessionEnded,
  toServerAssertion,
  toServerRegistration,
} from '@/lib/diary/unlock';

const secret = new Uint8Array(32).fill(9);

function response(clientExtensionResults: object): AuthenticationResponseJSON {
  return {
    id: 'aWQ',
    rawId: 'aWQ',
    response: { clientDataJSON: 'Y2Q', authenticatorData: 'YWQ', signature: 'c2ln' },
    clientExtensionResults,
    type: 'public-key',
  } as AuthenticationResponseJSON;
}

test('the PRF output is read as bytes, from an ArrayBuffer or a view', () => {
  const fromBuffer = prfOutput(response({ prf: { results: { first: secret.buffer } } }));
  assert.deepEqual(new Uint8Array(fromBuffer ?? new ArrayBuffer(0)), secret);
  const fromView = prfOutput(response({ prf: { results: { first: secret } } }));
  assert.deepEqual(new Uint8Array(fromView ?? new ArrayBuffer(0)), secret);
});

test('no PRF output is null, not an error', () => {
  assert.equal(prfOutput(response({})), null);
  assert.equal(prfOutput(response({ prf: { enabled: false } })), null);
  assert.equal(prfOutput(response({ prf: { results: {} } })), null);
});

test('what the server receives carries no extension output at all', () => {
  const withPrf = response({
    prf: { results: { first: secret.buffer } },
    credProps: { rk: true },
  });
  const sent = toServerAssertion(withPrf);
  assert.deepEqual(sent.clientExtensionResults, {});
  assert.doesNotMatch(JSON.stringify(sent), /prf|results/);
  // The original is untouched; the page still needs it.
  assert.ok(prfOutput(withPrf));
});

test('idle locks at 15 minutes, not a moment before', () => {
  const t0 = 1_000_000;
  assert.equal(idleExpired(t0, t0 + IDLE_LOCK_MS - 1), false);
  assert.equal(idleExpired(t0, t0 + IDLE_LOCK_MS), true);
  assert.equal(IDLE_LOCK_MS, 15 * 60_000);
});

/** An open page under watchIdle, its clock and what it did. */
function idlePage(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 1_000_000 });
  const win = new EventTarget();
  const doc = Object.assign(new EventTarget(), {
    visibilityState: 'visible' as DocumentVisibilityState,
  });
  const page = {
    did: [] as string[],
    busy: false,
    lastActivity: { current: Date.now() },
    input: (type = 'keydown') => win.dispatchEvent(new Event(type)),
    show: (visibilityState: DocumentVisibilityState = 'visible') => {
      doc.visibilityState = visibilityState;
      doc.dispatchEvent(new Event('visibilitychange'));
    },
    stop: () => {},
  };
  page.stop = watchIdle({
    win,
    doc,
    lastActivity: page.lastActivity,
    busy: () => page.busy,
    onIdle: () => page.did.push('lock'),
    onReturn: () => page.did.push('ask'),
  });
  t.after(() => page.stop());
  return page;
}

test('input keeps the page open; 15 minutes without any lock it', (t) => {
  const page = idlePage(t);
  t.mock.timers.tick(IDLE_LOCK_MS - IDLE_CHECK_MS);
  page.input('pointerdown');
  t.mock.timers.tick(IDLE_LOCK_MS - IDLE_CHECK_MS);
  assert.deepEqual(page.did, []);
  t.mock.timers.tick(IDLE_CHECK_MS);
  assert.deepEqual(page.did, ['lock']);
});

test('the first input after the limit passed locks; it does not restart the clock', (t) => {
  const page = idlePage(t);
  const last = page.lastActivity.current;
  page.lastActivity.current = last - IDLE_LOCK_MS;
  page.input();
  assert.deepEqual(page.did, ['lock']);
  assert.equal(page.lastActivity.current, last - IDLE_LOCK_MS);
});

test('coming back asks the server about the session, but not once the page locked itself', (t) => {
  const page = idlePage(t);
  page.show('hidden');
  assert.deepEqual(page.did, []);
  page.show();
  assert.deepEqual(page.did, ['ask']);
  page.lastActivity.current -= IDLE_LOCK_MS;
  page.show();
  assert.deepEqual(page.did, ['ask', 'lock']);
});

test('a busy page neither locks nor stops counting input; stopping ends the watch', (t) => {
  const page = idlePage(t);
  page.busy = true;
  page.lastActivity.current -= IDLE_LOCK_MS;
  t.mock.timers.tick(IDLE_CHECK_MS);
  page.input();
  assert.deepEqual(page.did, []);
  assert.equal(page.lastActivity.current, Date.now());
  page.stop();
  page.busy = false;
  page.lastActivity.current -= IDLE_LOCK_MS;
  page.input();
  page.show();
  t.mock.timers.tick(IDLE_CHECK_MS);
  assert.deepEqual(page.did, []);
});

test('a registration sends whether PRF is enabled, and no other extension output', () => {
  const made = {
    id: 'aWQ',
    rawId: 'aWQ',
    response: { clientDataJSON: 'Y2Q', attestationObject: 'YW8' },
    clientExtensionResults: {
      prf: { enabled: true, results: { first: secret.buffer } },
      credProps: { rk: true },
    },
    type: 'public-key',
  } as unknown as RegistrationResponseJSON;
  assert.deepEqual(toServerRegistration(made).clientExtensionResults, {
    prf: { enabled: true },
  });
  const without = { ...made, clientExtensionResults: {} };
  assert.deepEqual(toServerRegistration(without).clientExtensionResults, {
    prf: { enabled: false },
  });
});

test('enroll refusals read as what the page says', () => {
  assert.equal(enrollFailure(400, 'no prf'), 'enroll-no-prf');
  assert.equal(enrollFailure(401, 'setup code expired'), 'setup-expired');
  assert.equal(enrollFailure(401, 'unlock again'), 'unlock-again');
  assert.equal(enrollFailure(401, 'locked'), 'ended');
  assert.equal(enrollFailure(409, 'diary already set up'), 'setup-used');
  assert.equal(enrollFailure(409, 'too many passkeys'), 'enroll-full');
  assert.equal(enrollFailure(409, 'already added'), 'enroll-exists');
  assert.equal(enrollFailure(400, 'registration failed'), 'refused');
  assert.equal(enrollFailure(503, 'diary unavailable'), 'unavailable');
  assert.equal(enrollFailure(429, 'too many attempts'), 'unavailable');
});

test('a setup code is read from the fragment only in its exact form', () => {
  const code = 'A'.repeat(43);
  assert.equal(readSetupFragment(`#setup=${code}`), code);
  for (const bad of [
    '',
    '#',
    `#setup=${code}x`,
    `#setup=${'A'.repeat(42)}`,
    `#x=${code}`,
  ]) {
    assert.equal(readSetupFragment(bad), null, bad);
  }
});

test('the visibility re-check: only a 401 means the session ended', async (t) => {
  const asked: string[] = [];
  let answer: () => Promise<Response> = async () => new Response('{}', { status: 401 });
  t.after(() => mock.restoreAll());
  mock.method(globalThis, 'fetch', (url: string) => {
    asked.push(url);
    return answer();
  });
  assert.equal(await sessionEnded(), true);
  assert.deepEqual(asked, ['/api/diary/passkeys']);
  answer = async () => new Response('{}', { status: 200 });
  assert.equal(await sessionEnded(), false);
  // Offline or a server error says nothing about the session: stay open.
  answer = async () => new Response('{}', { status: 503 });
  assert.equal(await sessionEnded(), false);
  answer = () => Promise.reject(new TypeError('offline'));
  assert.equal(await sessionEnded(), false);
});
