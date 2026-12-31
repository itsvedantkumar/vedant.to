// Covers lib/redact-notify.ts, the alert sent when someone opens a redacted
// line. The reveal is not persisted anywhere, so the same reader unlocks the
// same lines on every reload; what these tests pin is that the first of those
// reaches the inbox, that other lines are their own notice whatever page the
// browser names, and that the notices leave the day's mail quota room.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  announceUnlock,
  NOTICE_WINDOW_SECONDS,
  NOTICES_PER_DAY,
  type NoticeStore,
} from '@/lib/redact-notify';

type Claim = { key: string; value: string; opts: { nx: true; ex: number } };

/** Stands in for Upstash: `set` with NX answers 'OK' once, then null. */
function fakeStore(): NoticeStore & { claims: Claim[] } {
  const taken = new Set<string>();
  const counts = new Map<string, number>();
  const claims: Claim[] = [];
  const add = async (key: string, by: number) => {
    const next = (counts.get(key) ?? 0) + by;
    counts.set(key, next);
    return next;
  };
  return {
    claims,
    async set(key, value, opts) {
      claims.push({ key, value, opts });
      if (taken.has(key)) return null;
      taken.add(key);
      return 'OK';
    },
    del: async (key) => Number(taken.delete(key)),
    incr: (key) => add(key, 1),
    decr: (key) => add(key, -1),
    expire: async () => 1,
  };
}

function recorder(): {
  send: (subject: string, text: string) => Promise<boolean>;
  sent: { subject: string; text: string }[];
} {
  const sent: { subject: string; text: string }[] = [];
  return {
    sent,
    send: async (subject, text) => {
      sent.push({ subject, text });
      return true;
    },
  };
}

const event = {
  page: '/sidequests',
  lines: ['r1.one', 'r1.two'],
  ip: '203.0.113.7',
  context: 'ip: 203.0.113.7',
};

test('the first unlock sends one mail that names the page and counts its lines', async () => {
  const mail = recorder();
  const outcome = await announceUnlock({ store: fakeStore(), send: mail.send }, event);

  assert.equal(outcome, 'sent');
  assert.equal(mail.sent.length, 1);
  assert.match(mail.sent[0].subject, /unlocked/);
  assert.equal(
    mail.sent[0].text,
    'page, as the browser reported it: /sidequests\nlines: 2\nip: 203.0.113.7'
  );
});

test('a repeat unlock of the same lines by the same address is silent', async () => {
  const mail = recorder();
  const deps = { store: fakeStore(), send: mail.send };

  assert.equal(await announceUnlock(deps, event), 'sent');
  assert.equal(await announceUnlock(deps, event), 'deduped');
  // Another line of the page clicked first: the same lines in another order.
  const reordered = { ...event, lines: event.lines.toReversed() };
  assert.equal(await announceUnlock(deps, reordered), 'deduped');
  assert.equal(mail.sent.length, 1);
});

test('the page a browser names never decides whether a notice is new', async () => {
  const mail = recorder();
  const deps = { store: fakeStore(), send: mail.send };

  assert.equal(await announceUnlock(deps, event), 'sent');
  assert.equal(await announceUnlock(deps, { ...event, page: '/daily/x' }), 'deduped');
  assert.equal(await announceUnlock(deps, { ...event, lines: ['r1.three'] }), 'sent');
  assert.equal(mail.sent.length, 2);
});

test('a different address is its own notice; one IPv6 /64 is one address', async () => {
  const mail = recorder();
  const deps = { store: fakeStore(), send: mail.send };

  await announceUnlock(deps, event);
  assert.equal(await announceUnlock(deps, { ...event, ip: '198.51.100.4' }), 'sent');
  assert.equal(await announceUnlock(deps, { ...event, ip: '2001:db8:1:2::1' }), 'sent');
  assert.equal(
    await announceUnlock(deps, { ...event, ip: '2001:db8:1:2::9' }),
    'deduped'
  );
});

test('the claim is NX and expires, so the window reopens on its own', async () => {
  const store = fakeStore();
  await announceUnlock({ store, send: recorder().send }, event);

  const [claim] = store.claims;
  assert.equal(claim.opts.nx, true);
  assert.equal(claim.opts.ex, NOTICE_WINDOW_SECONDS);
});

test('a day has a fixed number of notices, and the last one says so', async (t) => {
  const logged = t.mock.method(console, 'error', () => {});
  const mail = recorder();
  const deps = { store: fakeStore(), send: mail.send };
  const unlock = (i: number) => announceUnlock(deps, { ...event, lines: [`r1.${i}`] });

  for (let i = 0; i < NOTICES_PER_DAY; i++) assert.equal(await unlock(i), 'sent');
  assert.equal(await unlock(NOTICES_PER_DAY), 'capped');
  assert.equal(await unlock(NOTICES_PER_DAY + 1), 'capped');

  assert.equal(mail.sent.length, NOTICES_PER_DAY);
  assert.doesNotMatch(mail.sent.at(-2)?.text ?? '', /last notice/);
  assert.match(mail.sent.at(-1)?.text ?? '', /last notice/);
  assert.equal(logged.mock.callCount(), 2);
});

test('without a store it still sends: no Redis means no dedup, not no alert', async () => {
  const mail = recorder();
  const outcome = await announceUnlock({ store: null, send: mail.send }, event);

  assert.equal(outcome, 'sent');
  assert.equal(mail.sent.length, 1);
});

for (const [name, send] of [
  ['refused', async () => false],
  ['thrown', () => Promise.reject(new Error('resend down'))],
] as const) {
  test(`a mail that is ${name} is not a notice: the next unlock sends it`, async (t) => {
    t.mock.method(console, 'error', () => {});
    const store = fakeStore();
    const mail = recorder();
    // More failures than a day has notices: none of them uses one up.
    for (let i = 0; i <= NOTICES_PER_DAY; i++) {
      assert.equal(await announceUnlock({ store, send }, event), 'failed');
    }
    assert.equal(await announceUnlock({ store, send: mail.send }, event), 'sent');
    assert.equal(mail.sent.length, 1);
  });
}

test('a failing store is swallowed too, and sends nothing', async (t) => {
  t.mock.method(console, 'error', () => {});
  const mail = recorder();
  const store = {
    ...fakeStore(),
    set: () => Promise.reject(new Error('redis down')),
  };

  assert.equal(await announceUnlock({ store, send: mail.send }, event), 'failed');
  assert.equal(mail.sent.length, 0);
});
