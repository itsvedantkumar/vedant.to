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
  needsUnaskedMark,
  pageConsentState,
  whenConsented,
} from '@/lib/consent';

/** A visitor id as proxy.ts issues it (lib/visitor-id.ts). */
const VID = '0193f0c2-7b1e-7c3a-9d4f-1a2b3c4d5e6f';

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

/**
 * A page: its cookie jar as `document.cookie` behaves (or, `refused`, a
 * browser that keeps no cookies), its event target, and the page script's
 * reading of the switch under `eu`.
 */
function page(initial: string, { refused = false } = {}) {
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
      if (refused) return;
      const [pair] = line.split('; ');
      const [k, v] = pair.split('=') as [string, string];
      jar.set(k, v);
    },
  };
  const read = () => pageConsentState({ mode: 'eu', cookieHeader: doc.cookie });
  return { doc, target: new EventTarget(), read };
}

test('analytics start at once for a counted reader and never for one who said no', () => {
  for (const [cookie, runs] of [
    // The proxy counted this reader on this visit without asking.
    ['consent=unasked', 1],
    [`a=1; vid=${VID}; consent=unasked`, 1],
    // An id lasts 400 days: it may predate the switch, or a no that expired.
    [`vid=${VID}`, 0],
    ['consent=yes', 1],
    [`consent=yes; vid=${VID}`, 1],
    ['consent=no', 0],
    [`consent=no; vid=${VID}`, 0],
    // An id from before the reader was asked does not outrank the question.
    [`consent=ask; vid=${VID}`, 0],
  ] as const) {
    const { target, read } = page(cookie);
    let started = 0;
    whenConsented(read, target, () => started++);
    target.dispatchEvent(new Event(CONSENT_EVENT));
    assert.equal(started, runs, cookie);
  }
});

// Under `eu` the page script starts only on what the proxy left: its word that
// the reader need not be asked, or a yes. A load the proxy never saw left neither,
// and the reader may be one the proxy would have asked.
for (const [name, cookie, refused] of [
  // Chrome's speculation rules prerender the page: `sec-purpose: prefetch;prerender`.
  ['a prerendered first load', '', false],
  // A browser prefetch (`purpose: prefetch`) the proxy's matcher leaves out.
  ['a prefetched first load', '', false],
  // Landed on /dashboard or /auth (no visitor id), then went to / in the app:
  // the script runs once, and in-app navigation never reaches the proxy.
  [
    'an untracked landing, then an in-app visit',
    'theme=dark; ph_x_posthog=%7B%7D',
    false,
  ],
  // The proxy set the id, but the browser kept no cookie.
  ['a browser that refuses cookies', '', true],
] as const) {
  test(`eu: ${name} is not counted, and no banner is shown`, () => {
    const { target, read } = page(cookie, { refused });
    let started = 0;
    whenConsented(read, target, () => started++);
    assert.notEqual(read(), 'collect');
    // Not `ask`: only the proxy, which knows the country, asks (ConsentSlot).
    assert.notEqual(read(), 'ask');
    assert.equal(started, 0);
  });
}

test('eu: the unasked mark is the proxy’s to renew: another country asks again', () => {
  const cookieHeader = consentCookie('unasked', 'example.com').split(';')[0];
  assert.equal(consentState({ mode: 'eu', country: 'IN', cookieHeader }), 'collect');
  assert.equal(consentState({ mode: 'eu', country: 'DE', cookieHeader }), 'ask');
  assert.equal(
    consentCookie('unasked', 'example.com'),
    'consent=unasked; Path=/; SameSite=Lax; Secure'
  );
  // Set once a session, and never over an answer.
  assert.equal(needsUnaskedMark({ mode: 'eu', cookieHeader: `vid=${VID}` }), true);
  for (const answered of [cookieHeader, 'consent=yes']) {
    assert.equal(needsUnaskedMark({ mode: 'eu', cookieHeader: answered }), false);
  }
  assert.equal(needsUnaskedMark({ mode: 'off', cookieHeader: '' }), false);
});

test('off, unset or any other value never gates the page script', () => {
  for (const mode of [undefined, '', 'off', 'EU']) {
    for (const cookieHeader of ['', 'consent=ask', 'consent=no']) {
      assert.equal(
        pageConsentState({ mode, cookieHeader }),
        'collect',
        `${mode} ${cookieHeader}`
      );
    }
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
