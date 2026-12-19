// Covers lib/visitor-id.ts: the one long-lived id the server gives each
// reader. The cookie must last 400 days on the site and its subdomains, stay
// host-only elsewhere, and only ever carry a well-formed id; a reader PostHog
// already knows keeps their id.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { SITE_HOST } from '@/lib/constants';
import {
  adoptedId,
  DID_COOKIE,
  didCookie,
  didOf,
  isVisitorId,
  newVisitorId,
  RETURN_COOKIE,
  returnCookie,
  VISITOR_COOKIE,
  visitorBootstrap,
  visitorCookie,
} from '@/lib/visitor-id';

const TOKEN = 'phc_visitor_id_test_token';
const ID = '0193f3a4-5b6c-7d8e-9f01-23456789abcd';
const PH_COOKIE = `ph_${TOKEN}_posthog`;

afterEach(() => {
  delete process.env.NEXT_PUBLIC_POSTHOG_KEY;
});

/** A Cookie header holding PostHog's cookie the way posthog-js writes it. */
function withPostHog(props: unknown, extra = 'a=1'): string {
  return `${extra}; ${PH_COOKIE}=${encodeURIComponent(JSON.stringify(props))}`;
}

test('a visitor id is a lowercase UUID and nothing else', () => {
  assert.equal(VISITOR_COOKIE, 'vid');
  assert.equal(isVisitorId(ID), true);
  for (const bad of [
    ID.toUpperCase(),
    `${ID} `,
    ID.replaceAll('-', ''),
    `${ID}0`,
    '',
    'anonymous',
    null,
    undefined,
    42,
  ]) {
    assert.equal(isVisitorId(bad), false, String(bad));
  }
});

test('new ids are UUIDv7: time-ordered, version 7, RFC variant, never repeated', () => {
  const before = Date.now();
  const ids = Array.from({ length: 200 }, newVisitorId);
  const after = Date.now();
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) {
    assert.equal(isVisitorId(id), true, id);
    assert.equal(id[14], '7', id);
    assert.match(id[19], /[89ab]/, id);
    const ms = parseInt(id.slice(0, 8) + id.slice(9, 13), 16);
    assert.ok(ms >= before && ms <= after, `${id} stamped ${ms}`);
  }
});

test('on the site host the cookie covers every subdomain for 400 days, readable by the page', () => {
  assert.equal(
    visitorCookie(ID, SITE_HOST),
    `vid=${ID}; Domain=${SITE_HOST}; Path=/; Max-Age=34560000; SameSite=Lax; Secure`
  );
  assert.doesNotMatch(visitorCookie(ID, SITE_HOST), /HttpOnly/i);
});

test('on any other host the cookie is host-only; Secure is dropped only on local hosts', () => {
  for (const host of ['my-branch-abc.vercel.app', `x${SITE_HOST}`, `www.${SITE_HOST}`]) {
    assert.equal(
      visitorCookie(ID, host),
      `vid=${ID}; Path=/; Max-Age=34560000; SameSite=Lax; Secure`,
      host
    );
  }
  for (const host of ['localhost', '127.0.0.1']) {
    assert.equal(
      visitorCookie(ID, host),
      `vid=${ID}; Path=/; Max-Age=34560000; SameSite=Lax`,
      host
    );
  }
});

test('a reader PostHog already knows keeps their id', () => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  assert.equal(
    adoptedId(withPostHog({ distinct_id: ID, $sesid: [1, 'x', 2], $epp: true })),
    ID
  );
  // posthog-js writes the cookie first, so it may lead the header.
  assert.equal(
    adoptedId(`${PH_COOKIE}=${encodeURIComponent(JSON.stringify({ distinct_id: ID }))}`),
    ID
  );
});

test('a PostHog cookie that is not a usable id is ignored', () => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  for (const [label, header] of [
    ['no cookie', ''],
    ['other cookies only', 'a=1; b=2'],
    ['identified id', withPostHog({ distinct_id: 'someone@example.test' })],
    ['uppercase id', withPostHog({ distinct_id: ID.toUpperCase() })],
    ['numeric id', withPostHog({ distinct_id: 12 })],
    ['no id', withPostHog({ $device_id: ID })],
    ['array', withPostHog([ID])],
    ['null', withPostHog(null)],
    ['not JSON', `${PH_COOKIE}=%7Bdistinct_id`],
    ['bad escape', `${PH_COOKIE}=%E0%A4%A`],
    [
      'another project',
      `ph_phc_other_posthog=${encodeURIComponent(JSON.stringify({ distinct_id: ID }))}`,
    ],
    [
      'prefixed name',
      `x${PH_COOKIE}=${encodeURIComponent(JSON.stringify({ distinct_id: ID }))}`,
    ],
  ] as const) {
    assert.equal(adoptedId(header), null, label);
  }
});

test('an oversized PostHog cookie is never parsed', () => {
  process.env.NEXT_PUBLIC_POSTHOG_KEY = TOKEN;
  const padded = withPostHog({ distinct_id: ID, pad: 'x'.repeat(4096) });
  assert.equal(adoptedId(padded), null);
});

test('without the project token nothing is adopted', () => {
  assert.equal(adoptedId(withPostHog({ distinct_id: ID })), null);
});

test('the page script hands PostHog the server’s id as an anonymous one', () => {
  const bootstrap = { distinctID: ID, isIdentifiedID: false };
  assert.deepEqual(visitorBootstrap(`a=1; vid=${ID}; b=2`), bootstrap);
  assert.deepEqual(visitorBootstrap(`vid=${ID}`), bootstrap);
  // A preview's host-only cookie can sit beside the site-wide one.
  assert.deepEqual(visitorBootstrap(`vid=nope; vid=${ID}`), bootstrap);
  for (const cookie of ['', 'vid=not-an-id', `xvid=${ID}`, `vid=${ID.toUpperCase()}`]) {
    assert.equal(visitorBootstrap(cookie), null, cookie);
  }
});

// --- what the visitor did (`vd`) -------------------------------------------------

test('the did cookie has the id cookie’s scope and lifetime, out of scripts’ reach', () => {
  assert.equal(DID_COOKIE, 'vd');
  assert.equal(
    didCookie('s', SITE_HOST),
    `vd=s; Domain=${SITE_HOST}; Path=/; Max-Age=34560000; SameSite=Lax; Secure; HttpOnly`
  );
  assert.equal(
    didCookie('0', 'my-branch.vercel.app'),
    'vd=0; Path=/; Max-Age=34560000; SameSite=Lax; Secure; HttpOnly'
  );
  assert.equal(
    didCookie('c', 'localhost'),
    'vd=c; Path=/; Max-Age=34560000; SameSite=Lax; HttpOnly'
  );
});

test('the return cookie has the id cookie’s scope and lifetime, out of scripts’ reach', () => {
  assert.equal(RETURN_COOKIE, 'vr');
  assert.equal(
    returnCookie(SITE_HOST),
    `vr=1; Domain=${SITE_HOST}; Path=/; Max-Age=34560000; SameSite=Lax; Secure; HttpOnly`
  );
  assert.equal(
    returnCookie('my-branch.vercel.app'),
    'vr=1; Path=/; Max-Age=34560000; SameSite=Lax; Secure; HttpOnly'
  );
  assert.equal(
    returnCookie('localhost'),
    'vr=1; Path=/; Max-Age=34560000; SameSite=Lax; HttpOnly'
  );
});

test('didOf reads the three levels and nothing else', () => {
  assert.equal(didOf('0'), '');
  assert.equal(didOf('s'), 's');
  assert.equal(didOf('c'), 'c');
  for (const bad of [undefined, '', 'S', 'cc', '1', ' c', 'x']) {
    assert.equal(didOf(bad), null, String(bad));
  }
});
