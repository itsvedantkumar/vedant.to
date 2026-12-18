// Covers components/diary/notice.tsx where the words decide what the owner can
// do: a passkey that gave no PRF output before the diary existed must lead
// back to the CMS setup page, the only way forward; once the diary exists the
// same notice must not send the owner there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NoticeText, type Notice } from '@/components/diary/notice';
import { ADMIN_URL } from '@/lib/constants';

const html = (notice: Notice) =>
  renderToStaticMarkup(createElement(NoticeText, { notice }));

// The CMS lives on the admin host; the site host only redirects there.
const SETUP_LINK = `href="${ADMIN_URL}/auth/keystatic/diary"`;

test('no PRF output before the diary exists: set up again from the CMS', () => {
  const text = html('no-prf-first');
  assert.ok(text.includes(SETUP_LINK), text);
  assert.match(text, />set up again from the CMS</);
  assert.doesNotMatch(text, /open the diary with/);
});

test('no PRF output once the diary exists: no setup link, which would be refused', () => {
  const text = html('no-prf');
  assert.ok(!text.includes(SETUP_LINK), text);
  assert.doesNotMatch(text, /open the diary with/);
});
