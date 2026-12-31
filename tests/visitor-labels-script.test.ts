// scripts/visitor-labels.mjs recounts every visitor's kind from raw events by
// the Recount rule (docs/visitors.md) and, with --apply, stores it on the
// PostHog person with the facts the person lacks. It reads PostHog through
// HogQL; this fake answers each query with rows built from named columns, and
// takes the capture batches into its persons, so a second run sees the first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  EVIDENCE_COLUMNS,
  PERSON_COLUMNS,
  RANGE_STARTS,
  main,
} from '../scripts/visitor-labels.mjs';
import { windowOf } from '@/lib/posthog/query';

const KEY = 'phx_test_personal_key_0002';
const TOKEN = 'phc_test_project_token_0002';
const PROJECT = '4242';
const APP = 'https://us.posthog.com';
const BATCH = 'https://us.i.posthog.com/batch/';

type Props = Record<string, unknown>;
type Evidence = Record<string, unknown>;
type SetEvent = {
  event: string;
  properties: {
    distinct_id: string;
    $set: Props;
    $unset?: string[];
    $lib: string;
    $geoip_disable: boolean;
  };
};
type Body = { api_key?: string; batch?: SetEvent[]; query?: { query: string } };
type Call = { method: string; url: string; auth: string | null; body: Body | undefined };

/** Ids made in the same minute, as UUIDv7s are: only their ends tell them apart. */
const idOf = (n: number | string) =>
  `01a28d7c-feed-7ace-1234-5678${String(n).padStart(8, '0')}`;

/** Evidence of one id: some activity, nothing else, unless said. */
function seen(fields: Evidence = {}): Evidence {
  return {
    activity: 1,
    current: 1,
    currentViews: 0,
    views: 0,
    clicks: 0,
    serverViews: 1,
    days: 1,
    span: 0,
    reportedClicks: 0,
    reportedStays: 0,
    stamped: 0,
    lastOwner: null,
    scriptEvents: 0,
    reports: 0,
    ...fields,
  };
}

/** HogQL's `toString(person.properties.x)`: absent is null, the rest a string. */
const asHogQL = (v: unknown) => (v === undefined || v === null ? null : String(v));

type State = { evidence: Map<string, Evidence>; persons: Map<string, Props> };

const emptyState = (): State => ({ evidence: new Map(), persons: new Map() });

function fakePostHog(
  state: State,
  opts: { failQuery?: boolean; failBatch?: (n: number) => boolean } = {}
) {
  const calls: Call[] = [];
  let batches = 0;
  const json = (status: number, value: unknown) =>
    new Response(JSON.stringify(value), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  const fetch = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? 'GET';
    const body: Body | undefined =
      typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const auth = new Headers(init.headers).get('authorization');
    calls.push({ method, url, auth, body });
    if (url === BATCH && method === 'POST') {
      if (body?.api_key !== TOKEN) return json(401, { detail: 'bad token' });
      if (opts.failBatch?.(batches++)) return json(503, { detail: 'busy' });
      for (const e of body.batch ?? []) {
        const p = e.properties;
        const person = state.persons.get(p.distinct_id) ?? {};
        Object.assign(person, p.$set);
        for (const k of p.$unset ?? []) delete person[k];
        state.persons.set(p.distinct_id, person);
      }
      return json(200, { status: 'Ok' });
    }
    if (auth !== `Bearer ${KEY}`)
      return json(401, { detail: 'Invalid personal API key.' });
    if (url === `${APP}/api/projects/${PROJECT}/` && method === 'GET') {
      return json(200, { id: Number(PROJECT), api_token: TOKEN });
    }
    if (url === `${APP}/api/projects/${PROJECT}/query/` && method === 'POST') {
      if (opts.failQuery) return json(500, { detail: `refused ${KEY}` });
      const sql = body?.query?.query ?? '';
      if (sql.includes('FROM person_distinct_ids')) {
        return json(200, {
          results: [...state.persons].map(([id, props]) =>
            PERSON_COLUMNS.map((c: string) => (c === 'id' ? id : asHogQL(props[c])))
          ),
        });
      }
      return json(200, {
        results: [...state.evidence].map(([id, e]) =>
          EVIDENCE_COLUMNS.map((c: string) => (c === 'id' ? id : (e[c] ?? null)))
        ),
      });
    }
    return json(404, { detail: 'Not found.' });
  };
  return { fetch: fetch as typeof globalThis.fetch, calls };
}

function run(
  args: string[],
  fetch: typeof globalThis.fetch,
  env: Record<string, string> = { POSTHOG_PERSONAL_API_KEY: KEY }
) {
  const out: string[] = [];
  const io = {
    fetch,
    env,
    log: (line: string) => out.push(line),
    error: (line: string) => out.push(line),
  };
  return main(args, io).then((code: number) => ({ code, text: out.join('\n') }));
}

/** The `$set` events of every capture batch sent. */
const sent = (calls: Call[]) =>
  calls.filter((c) => c.url === BATCH).flatMap((c) => c.body?.batch ?? []);

/** One case per rule: [what, person, evidence, kind]. */
const CASES: [string, Props, Evidence, string][] = [
  [
    'the legacy owner flag',
    { $internal_or_test_user: true, net_kind: 'line' },
    {},
    'you',
  ],
  [
    'an owner-marked latest stamp',
    { net_kind: 'data-centre' },
    { stamped: 3, lastOwner: 'true' },
    'you',
  ],
  [
    'the legacy flag after a stamp without the mark (signed out)',
    { $internal_or_test_user: 'true', net_kind: 'line' },
    { stamped: 2, lastOwner: 'false' },
    'quick look',
  ],
  [
    'a data centre with page views only',
    { net_kind: 'data-centre' },
    { views: 5, days: 3 },
    'automated',
  ],
  ['a data centre that clicked', { net_kind: 'data-centre' }, { clicks: 1 }, 'reader'],
  [
    'a data centre that reported a click',
    { net_kind: 'data-centre' },
    { reportedClicks: 1 },
    'reader',
  ],
  [
    'one page, 29 s, on a line',
    { net_kind: 'line' },
    { views: 1, span: 29 },
    'quick look',
  ],
  ['one page with no network known', {}, { views: 1 }, 'quick look'],
  ['two script page views', { net_kind: 'mobile' }, { views: 2 }, 'reader'],
  ['two server page views, no network', {}, { serverViews: 2 }, 'reader'],
  ['two days', { net_kind: 'vpn' }, { days: 2 }, 'reader'],
  ['30 s between first and last', { net_kind: 'line' }, { span: 30 }, 'reader'],
  [
    '30 s wall clock from a reporting browser, never 30 visible s',
    { net_kind: 'line' },
    { views: 1, span: 600, reports: 1 },
    'quick look',
  ],
  [
    'a reported stay',
    { net_kind: 'unknown' },
    { reportedStays: 1, reports: 1 },
    'reader',
  ],
];

test('each rule of the recount gives its kind, and --apply stores it', async () => {
  const state = emptyState();
  CASES.forEach(([, person, evidence], i) => {
    state.persons.set(idOf(i), { visitor_kind: 'person', ...person });
    state.evidence.set(idOf(i), seen(evidence));
  });
  const ph = fakePostHog(state);
  const { code, text } = await run(['--project', PROJECT, '--apply'], ph.fetch);
  assert.equal(code, 0, text);
  CASES.forEach(([what, , , kind], i) => {
    assert.equal(state.persons.get(idOf(i))?.visitor_kind, kind, what);
  });
  const events = sent(ph.calls);
  assert.equal(events.length, CASES.length);
  assert.ok(events.every((e) => e.event === '$set'));
  assert.ok(events.every((e) => e.properties.$lib === 'site-server'));
  assert.ok(events.every((e) => e.properties.$geoip_disable === true));
});

test('a dry run prints stored against recounted and what the dashboard should show, sending nothing', async () => {
  const state = emptyState();
  state.persons.set(idOf(1), { visitor_kind: 'person', net_kind: 'line' });
  state.evidence.set(idOf(1), seen({ views: 3, currentViews: 3 }));
  state.persons.set(idOf(2), { visitor_kind: 'person', net_kind: 'line' });
  state.evidence.set(idOf(2), seen({ views: 1 }));
  state.persons.set(idOf(3), { visitor_kind: 'automated', net_kind: 'data-centre' });
  state.evidence.set(idOf(3), seen());
  state.persons.set(idOf(4), { $internal_or_test_user: 'true' });
  state.evidence.set(idOf(4), seen({ views: 2 }));
  // Seen before the range only: counted in the totals, not in the range line.
  state.persons.set(idOf(5), { net_kind: 'mobile' });
  state.evidence.set(idOf(5), seen({ views: 4, current: 0 }));
  const before = structuredClone([...state.persons]);
  const ph = fakePostHog(state);
  const { code, text } = await run(['--project', PROJECT, '--range', '90d'], ph.fetch);
  assert.equal(code, 0, text);
  assert.deepEqual(sent(ph.calls), []);
  assert.ok(ph.calls.every((c) => c.method === 'POST' && c.url.endsWith('/query/')));
  assert.deepEqual([...state.persons], before);
  assert.match(text, /^reader\s+0\s+2$/m);
  assert.match(text, /^quick look\s+0\s+1$/m);
  assert.match(text, /^automated\s+1\s+1$/m);
  assert.match(text, /^you\s+0\s+1$/m);
  assert.match(text, /^person\s+2\s+0$/m);
  assert.match(text, /^\(none\)\s+2\s+0$/m);
  assert.match(text, /differ: 4 of 5 ids/);
  assert.match(text, /…00000004\s+\(none\) → you \(legacy flag\)/);
  // The overview's visitors: readers with a script page view in the range.
  assert.match(
    text,
    /90d: 1 readers \(1 with a page view\) · 1 quick looks · 1 automated · 1 yours/
  );
  assert.match(text, /dry run/i);
  // Ids are cut to 8 characters, the key never printed.
  assert.ok(!text.includes(idOf(1)));
  assert.ok(!text.includes(KEY));
});

test('what a visitor can write is never printed as it came: other labels, odd ids', async () => {
  const state = emptyState();
  const odd = '\u001b]0;x\u0007\u202e';
  const long = 'x'.repeat(5000);
  state.evidence.set(`id-${odd}`, seen());
  state.evidence.set(idOf(1), seen());
  state.evidence.set(idOf(2), seen());
  state.persons.set(`id-${odd}`, { visitor_kind: odd, net_kind: odd });
  state.persons.set(idOf(1), { visitor_kind: long, net_kind: long });
  state.persons.set(idOf(2), { visitor_kind: 'person', net_kind: 'line' });
  const { fetch } = fakePostHog(state);
  const { text } = await run(['--project', PROJECT, '--range', '30d'], fetch);
  assert.doesNotMatch(text, /[^\P{C}\n]/u);
  assert.ok(Math.max(...text.split('\n').map((line) => line.length)) < 200);
  // Words no label ever had count together; an older label keeps its own line.
  assert.match(text, /^\(other\) +2 +0$/m);
  assert.match(text, /^person +1 +0$/m);
  assert.match(text, /…00000001 {2}\(other\) → quick look \(\(other\)\)/);
});

test('facts are filled only where the person lacks them; old labels are unset; a second run changes nothing', async () => {
  const id = idOf(7);
  const state: State = {
    evidence: new Map([
      [
        id,
        seen({
          views: 2,
          scriptEvents: 3,
          net_ip: '203.0.113.9',
          $os: 'Mac OS X',
          $browser: 'Safari',
          $browser_version: 18,
          $screen_width: 1440,
          $geoip_city_name: 'Pune',
          edge_city: 'Mumbai',
          intl_zone: 'Asia/Kolkata',
        }),
      ],
    ]),
    persons: new Map<string, Props>([
      [
        id,
        {
          visitor_kind: 'person',
          visitor_mine: 'probably you',
          visitor_why: '',
          net_kind: 'line',
          $os: 'iOS',
          $geoip_city_name: '',
        },
      ],
    ]),
  };
  const ph = fakePostHog(state);
  const first = await run(['--project', PROJECT, '--apply'], ph.fetch);
  assert.equal(first.code, 0, first.text);
  const [event] = sent(ph.calls);
  assert.deepEqual(event.properties.$set, {
    visitor_kind: 'reader',
    scripted: true,
    your_wifi: true,
    net_ip: '203.0.113.9',
    $browser: 'Safari',
    $browser_version: 18,
    $screen_width: 1440,
    $geoip_city_name: 'Pune',
    edge_city: 'Mumbai',
    intl_zone: 'Asia/Kolkata',
  });
  // An empty string is a value PostHog holds: unset like any other.
  assert.deepEqual(event.properties.$unset, ['visitor_mine', 'visitor_why']);
  assert.equal(state.persons.get(id)!.$os, 'iOS');

  const calls = ph.calls.length;
  const second = await run(['--project', PROJECT, '--apply'], ph.fetch);
  assert.equal(second.code, 0, second.text);
  assert.deepEqual(sent(ph.calls.slice(calls)), []);
  assert.match(second.text, /differ: 0 of 1 ids/);
  assert.match(second.text, /nothing to change/);
});

test('a stored true scripted is never turned off, and the owner is never your wifi', async () => {
  const state: State = {
    evidence: new Map([
      [idOf(1), seen({ views: 2 })],
      [idOf(2), seen({ views: 2, stamped: 1, lastOwner: 'true', scriptEvents: 1 })],
    ]),
    persons: new Map<string, Props>([
      [idOf(1), { visitor_kind: 'reader', scripted: true, net_kind: 'line' }],
      [idOf(2), { visitor_kind: 'you', visitor_mine: 'probably you', scripted: true }],
    ]),
  };
  const ph = fakePostHog(state);
  const { code, text } = await run(['--project', PROJECT, '--apply'], ph.fetch);
  assert.equal(code, 0, text);
  assert.deepEqual(
    sent(ph.calls).map((e) => [
      e.properties.distinct_id,
      e.properties.$set,
      e.properties.$unset,
    ]),
    [[idOf(2), {}, ['visitor_mine']]]
  );
});

test('stamped ids whose network lookup never answered are listed, at most 30 by name', async () => {
  const state = emptyState();
  const stamp = { stamped: 1, lastOwner: 'false' };
  // Stamped with an address but no network: 32 lost labels.
  for (let i = 0; i < 32; i++) {
    state.persons.set(idOf(i), { visitor_kind: 'quick look', net_ip: '203.0.113.9' });
    state.evidence.set(idOf(i), seen(stamp));
  }
  // Stamped and looked up: fine.
  state.persons.set(idOf(100), {
    visitor_kind: 'quick look',
    net_ip: '203.0.113.9',
    net_kind: 'line',
  });
  state.evidence.set(idOf(100), seen(stamp));
  // Never stamped: its address is the relabel's, filled without a lookup.
  state.persons.set(idOf(101), { visitor_kind: 'quick look', net_ip: '203.0.113.9' });
  state.evidence.set(idOf(101), seen());
  const ph = fakePostHog(state);
  const { code, text } = await run(['--project', PROJECT], ph.fetch);
  assert.equal(code, 0, text);
  assert.match(text, /^no network: 32 stamped ids have net_ip but no net_kind$/m);
  const named = text.match(/^ {2}…\d{8}$/gm) ?? [];
  assert.equal(named.length, 30);
  assert.ok(named.includes(`  …${idOf(0).slice(-8)}`));
  assert.ok(!text.includes(`…${idOf(100).slice(-8)}`));
  assert.ok(!text.includes(`…${idOf(101).slice(-8)}`));
  assert.match(text, /^ {2}… 2 more$/m);
});

test('--apply sends one batch per 500 people and reports a failed batch without stopping', async () => {
  const state = emptyState();
  for (let i = 0; i < 1001; i++) {
    state.persons.set(idOf(i), { net_kind: 'line' });
    state.evidence.set(idOf(i), seen());
  }
  const ph = fakePostHog(state, { failBatch: (n) => n === 1 });
  const { code, text } = await run(['--project', PROJECT, '--apply'], ph.fetch);
  assert.equal(code, 1);
  assert.deepEqual(
    ph.calls.filter((c) => c.url === BATCH).map((c) => c.body?.batch?.length),
    [500, 500, 1]
  );
  assert.match(text, /batch 2 of 3.*HTTP 503/);
  assert.ok(!text.includes(TOKEN) && !text.includes(KEY));
  assert.equal(state.persons.get(idOf(1000))?.visitor_kind, 'quick look');
  assert.equal(state.persons.get(idOf(600))?.visitor_kind, undefined);
});

test('a failed query sends nothing and never prints the key', async () => {
  const state = emptyState();
  state.evidence.set(idOf(1), seen());
  const ph = fakePostHog(state, { failQuery: true });
  const { code, text } = await run(['--project', PROJECT, '--apply'], ph.fetch);
  assert.equal(code, 1);
  assert.match(text, /HTTP 500/);
  assert.ok(!text.includes(KEY), text);
  assert.deepEqual(sent(ph.calls), []);
});

test('bad arguments or no key ask PostHog nothing', async () => {
  const ph = fakePostHog(emptyState());
  for (const args of [
    [],
    ['--project', '12a'],
    ['--project', PROJECT, '--range', '45d'],
    ['--project', PROJECT, '--range'],
    ['--project', PROJECT, '--force'],
  ]) {
    assert.equal((await run(args, ph.fetch)).code, 2, args.join(' '));
  }
  const noKey = await run(['--project', PROJECT], ph.fetch, {});
  assert.equal(noKey.code, 1);
  assert.match(noKey.text, /POSTHOG_PERSONAL_API_KEY/);
  assert.deepEqual(ph.calls, []);
});

test('each range starts where the dashboard’s does', () => {
  for (const range of ['today', '7d', '30d', '90d', '12m'] as const) {
    assert.equal(RANGE_STARTS[range], windowOf(range).start, range);
  }
  assert.deepEqual(Object.keys(RANGE_STARTS).sort(), [
    '12m',
    '30d',
    '7d',
    '90d',
    'today',
  ]);
});
