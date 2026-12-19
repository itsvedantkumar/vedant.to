// Covers lib/consent.ts, the consent switch both proxy.ts and the page script
// decide by: whether a reader is counted, asked first, or left alone; the
// cookie that remembers the answer; and starting analytics once a reader agrees.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  answerConsent,
  CONSENT_EVENT,
  consentCookie,
  consentState,
  whenConsented,
} from '@/lib/consent';

const COUNTRIES = ['DE', 'FR', 'IE', 'NO', 'IS', 'LI', 'GB', 'CH', 'IN', 'US', null];

test('off, unset or any other value never gates, whatever the country or cookie', () => {
  for (const mode of [undefined, '', 'off', 'EU', 'on', 'true']) {
    for (const country of COUNTRIES) {
      for (const cookieHeader of ['', 'consent=ask', 'consent=no']) {
        assert.equal(
          consentState({ mode, country, cookieHeader }),
          'collect',
          `${mode} ${country} ${cookieHeader}`
        );
      }
    }
  }
});

test('eu asks a reader in the EU, the EEA, Britain or Switzerland until they agree', () => {
  for (const country of ['DE', 'FR', 'IE', 'GR', 'NO', 'IS', 'LI', 'GB', 'CH', 'de']) {
    assert.equal(consentState({ mode: 'eu', country, cookieHeader: '' }), 'ask', country);
    assert.equal(
      consentState({ mode: 'eu', country, cookieHeader: 'a=1; consent=ask' }),
      'ask',
      country
    );
    assert.equal(
      consentState({ mode: 'eu', country, cookieHeader: 'a=1; consent=yes; b=2' }),
      'collect',
      country
    );
  }
});

test('eu never gates a reader elsewhere or of unknown country', () => {
  for (const country of ['IN', 'US', 'BR', 'TR', 'RU', '', null]) {
    assert.equal(
      consentState({ mode: 'eu', country, cookieHeader: '' }),
      'collect',
      String(country)
    );
  }
});

test('a no is remembered, and only an exact answer counts', () => {
  assert.equal(
    consentState({ mode: 'eu', country: 'DE', cookieHeader: 'consent=no' }),
    'declined'
  );
  // The page script never knows the country: the proxy's `ask` cookie carries it.
  assert.equal(
    consentState({ mode: 'eu', country: null, cookieHeader: 'consent=ask' }),
    'ask'
  );
  assert.equal(
    consentState({ mode: 'eu', country: null, cookieHeader: 'consent=no' }),
    'declined'
  );
  for (const forged of ['consent=YES', 'consent=yes1', 'xconsent=yes', 'consent=']) {
    assert.equal(
      consentState({ mode: 'eu', country: 'DE', cookieHeader: forged }),
      'ask',
      forged
    );
  }
});

test('the answer cookies: ask lasts the session, yes 400 days, no 180; Secure but on local http', () => {
  assert.equal(
    consentCookie('ask', 'example.com'),
    'consent=ask; Path=/; SameSite=Lax; Secure'
  );
  assert.equal(
    consentCookie('yes', 'example.com'),
    'consent=yes; Path=/; Max-Age=34560000; SameSite=Lax; Secure'
  );
  assert.equal(
    consentCookie('no', 'example.com'),
    'consent=no; Path=/; Max-Age=15552000; SameSite=Lax; Secure'
  );
  assert.equal(consentCookie('ask', 'localhost'), 'consent=ask; Path=/; SameSite=Lax');
  assert.equal(
    consentCookie('yes', '127.0.0.1'),
    'consent=yes; Path=/; Max-Age=34560000; SameSite=Lax'
  );
});

/** A page: its cookie jar as `document.cookie` behaves, and its event target. */
function page(initial: string) {
  const jar = new Map(
    initial
      .split('; ')
      .filter(Boolean)
      .map((entry) => entry.split('=') as [string, string])
  );
  const doc = {
    get cookie() {
      return [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    },
    set cookie(line: string) {
      const [pair] = line.split('; ');
      const [k, v] = pair.split('=') as [string, string];
      jar.set(k, v);
    },
  };
  const read = () =>
    consentState({ mode: 'eu', country: null, cookieHeader: doc.cookie });
  return { doc, target: new EventTarget(), read };
}

test('analytics start at once for a counted reader and never for one who said no', () => {
  for (const [cookie, runs] of [
    ['', 1],
    ['consent=yes', 1],
    ['consent=no', 0],
  ] as const) {
    const { target, read } = page(cookie);
    let started = 0;
    whenConsented(read, target, () => started++);
    target.dispatchEvent(new Event(CONSENT_EVENT));
    assert.equal(started, runs, cookie);
  }
});

test('an asked reader starts analytics on agree, once, without a reload', () => {
  const { doc, target, read } = page('vid=x; consent=ask');
  let started = 0;
  whenConsented(read, target, () => started++);
  assert.equal(started, 0);
  answerConsent('yes', doc, target, 'example.com');
  assert.match(doc.cookie, /(^|; )consent=yes(;|$)/);
  assert.equal(started, 1);
  answerConsent('yes', doc, target, 'example.com');
  assert.equal(started, 1);
});

test('an asked reader who says no is remembered and never counted', () => {
  const { doc, target, read } = page('consent=ask');
  let started = 0;
  whenConsented(read, target, () => started++);
  answerConsent('no', doc, target, 'example.com');
  assert.match(doc.cookie, /(^|; )consent=no(;|$)/);
  assert.equal(read(), 'declined');
  assert.equal(started, 0);
});
