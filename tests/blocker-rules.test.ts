// The tracker-list rules that blocked the page script's requests under
// /ingest, read from the lists on 18 Dec 2026, against the /mx paths the
// script uses now. A reader running these lists must still be counted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SITE_URL } from '@/lib/constants';

const RULES = [
  ['EasyPrivacy', '/i/v0/e/*'],
  ['EasyPrivacy', '/ingest/array/*/config.js'],
  ['EasyPrivacy', '/ingest/i/v0/*'],
  ['EasyPrivacy', '/posthog-recorder.js'],
  ['uBlock filters – Privacy', '/ingest/*^ip='],
  ['AdGuard Tracking Protection', '/ingest/*ip=*&ver='],
  ['AdGuard Tracking Protection', '/posthog-recorder.js'],
] as const;

/**
 * True when `rule[i..]` matches `url` from `j` on, as Adblock Plus reads an
 * unanchored pattern: `*` is any run of characters, `^` a separator (anything
 * but a letter, digit, `_ - . %`) or the end of the address.
 */
function matchesFrom(rule: string, i: number, url: string, j: number): boolean {
  if (i === rule.length) return true;
  const char = rule[i];
  if (char === '*') {
    for (let k = j; k <= url.length; k++)
      if (matchesFrom(rule, i + 1, url, k)) return true;
    return false;
  }
  if (char === '^') {
    if (j === url.length) return matchesFrom(rule, i + 1, url, j);
    return !/[\w\-.%]/.test(url[j]) && matchesFrom(rule, i + 1, url, j + 1);
  }
  return url[j] === char && matchesFrom(rule, i + 1, url, j + 1);
}

/** The rules that block `url`, an unanchored pattern matching anywhere in it. */
function blockedBy(url: string): string[] {
  return RULES.filter(([, rule]) =>
    Array.from({ length: url.length + 1 }, (_, j) => j).some((j) =>
      matchesFrom(rule, 0, url, j)
    )
  ).map(([list, rule]) => `${list}: ${rule}`);
}

const TOKEN = 'phc_blocker_test';

test('no rule blocks what the page script sends under /mx', () => {
  for (const path of [
    '/mx/e/?ip=0&_=1766100000000&ver=1.456.2&compression=gzip-js',
    '/mx/flags/?v=2&config=true&ip=0&_=1766100000000&ver=1.456.2',
    '/mx/s/?ip=0&_=1766100000000&ver=1.456.2&compression=gzip-js',
    `/mx/array/${TOKEN}/config?ip=0&_=1766100000000&ver=1.456.2`,
  ]) {
    assert.deepEqual(blockedBy(`${SITE_URL}${path}`), [], path);
  }
});

test('the rules do block the old paths, so the check above can fail', () => {
  assert.deepEqual(blockedBy(`${SITE_URL}/ingest/i/v0/e/?ip=0&_=1&ver=1.456.2`), [
    'EasyPrivacy: /i/v0/e/*',
    'EasyPrivacy: /ingest/i/v0/*',
    'uBlock filters – Privacy: /ingest/*^ip=',
    'AdGuard Tracking Protection: /ingest/*ip=*&ver=',
  ]);
  assert.notDeepEqual(blockedBy(`${SITE_URL}/ingest/e/?ip=0&_=1&ver=1.456.2`), []);
  assert.notDeepEqual(blockedBy(`${SITE_URL}/ingest/array/${TOKEN}/config.js`), []);
});

test('PostHog’s own events path stays blocked under any prefix, which is why the config route drops it', () => {
  assert.deepEqual(blockedBy(`${SITE_URL}/mx/i/v0/e/?ip=0&ver=1.456.2`), [
    'EasyPrivacy: /i/v0/e/*',
  ]);
  // The recorder is fetched by name: readers with these lists are counted, not recorded.
  assert.equal(
    blockedBy(`${SITE_URL}/mx/static/posthog-recorder.js?v=1.456.2`).length,
    2
  );
});
