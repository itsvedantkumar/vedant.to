// Covers lib/diary/session.ts: the diary's cookie is its own. A CMS session
// never opens the diary and a diary session never opens the CMS, even though
// both are signed from the same secret; and a diary session ends 30 minutes
// after its last refresh, and 12 hours after its passkey unlock, whatever.
import { afterEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { signSession, verifySession } from '@/lib/auth/session';
import {
  DIARY_IDLE_SEC,
  DIARY_MAX_SEC,
  diaryChallengeCookie,
  diarySessionCookie,
  signDiarySession,
  verifyDiarySession,
} from '@/lib/diary/session';

const SECRET = 'diary-session-test-secret-32-chars-long!';
const CID = 'a'.repeat(43);
const T0 = Date.UTC(2026, 11, 11, 4, 30);
const sec = (ms: number) => Math.floor(ms / 1000);

afterEach(() => mock.timers.reset());

function at(ms: number) {
  mock.timers.reset();
  mock.timers.enable({ apis: ['Date'], now: ms });
}

test('a diary session round-trips and carries its claims', async () => {
  at(T0);
  const { value, maxAge } = await signDiarySession(
    { cid: CID, ep: 3, auth: sec(T0) },
    SECRET
  );
  assert.equal(maxAge, DIARY_IDLE_SEC);
  const s = await verifyDiarySession(value, SECRET);
  assert.equal(s?.sub, 'diary');
  assert.equal(s?.cid, CID);
  assert.equal(s?.ep, 3);
  assert.equal(s?.exp, sec(T0) + DIARY_IDLE_SEC);
});

test('it ends after 30 idle minutes', async () => {
  at(T0);
  const { value } = await signDiarySession({ cid: CID, ep: 0, auth: sec(T0) }, SECRET);
  at(T0 + (DIARY_IDLE_SEC - 1) * 1000);
  assert.ok(await verifyDiarySession(value, SECRET));
  at(T0 + DIARY_IDLE_SEC * 1000);
  assert.equal(await verifyDiarySession(value, SECRET), null);
});

test('refreshing never stretches it past 12 hours from the unlock', async () => {
  at(T0 + (DIARY_MAX_SEC - 600) * 1000);
  const { value, maxAge } = await signDiarySession(
    { cid: CID, ep: 0, auth: sec(T0) },
    SECRET
  );
  assert.equal(maxAge, 600);
  at(T0 + DIARY_MAX_SEC * 1000);
  assert.equal(await verifyDiarySession(value, SECRET), null);
});

test('a tampered, truncated or foreign-key cookie is refused', async () => {
  const { value } = await signDiarySession(
    { cid: CID, ep: 0, auth: sec(Date.now()) },
    SECRET
  );
  const [body, sig] = value.split('.');
  const forged = JSON.parse(atob(body.replace(/-/g, '+').replace(/_/g, '/')));
  forged.ep = 99;
  const forgedBody = btoa(JSON.stringify(forged))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  for (const bad of [`${forgedBody}.${sig}`, body, `${value}.x`, 'x'.repeat(600), '']) {
    assert.equal(await verifyDiarySession(bad, SECRET), null, bad.slice(0, 20));
  }
  assert.equal(await verifyDiarySession(value, `${SECRET}x`), null);
  assert.equal(await verifyDiarySession(value, undefined), null);
});

test('a CMS session is not a diary session, and the reverse', async () => {
  const cms = await signSession({ m: 'passkey', cid: CID, ep: 0 }, SECRET);
  assert.equal(await verifyDiarySession(cms, SECRET), null);
  const diary = await signDiarySession(
    { cid: CID, ep: 0, auth: sec(Date.now()) },
    SECRET
  );
  assert.equal(await verifySession(diary.value, SECRET), null);
});

test('cookies are host-only, HttpOnly, SameSite=Strict, Secure on https', () => {
  for (const c of [diarySessionCookie('v', 60, true), diaryChallengeCookie('n', true)]) {
    assert.match(c, /; HttpOnly/);
    assert.match(c, /; SameSite=Strict/);
    assert.match(c, /; Path=\//);
    assert.match(c, /; Secure$/);
    assert.doesNotMatch(c, /Domain/i);
  }
  assert.doesNotMatch(diarySessionCookie('v', 60, false), /Secure/);
  assert.match(diarySessionCookie('v', 60, true), /^diary_session=v;/);
});
