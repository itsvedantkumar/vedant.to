// scripts/posthog-setup.mjs makes PostHog itself count only readers: the bot
// filter transformation, person properties read as of the query, one
// test-account filter entry (visitor_kind is reader), fifteen cohorts and an
// alert for a day without page views. It only adds or patches, removing only
// its own earlier filter entries, leaves an existing transformation or alert
// alone, and without --apply it reads and prints, writing nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { desiredState, main, plan } from '../scripts/posthog-setup.mjs';
import type { Json } from '../scripts/posthog-setup.mjs';

const KEY = 'phx_test_personal_key_0001';
const PROJECT = '4242';
const BASE = 'https://us.posthog.com';

type Call = { method: string; url: string; auth: string | null; body: Json | undefined };
type State = {
  hog: Json[];
  project: Json;
  cohorts: Json[];
  alerts: Json[];
  insights: Json[];
};

const ORG_FILTER = { key: 'id', type: 'cohort', value: 403725, operator: 'not_in' };
const READERS = {
  key: 'visitor_kind',
  type: 'person',
  value: ['reader'],
  operator: 'exact',
};
const OLD_KIND = {
  key: 'visitor_kind',
  type: 'person',
  value: ['automated'],
  operator: 'is_not',
};
const OLD_MINE = {
  key: 'visitor_mine',
  type: 'person',
  value: ['you', 'probably you'],
  operator: 'is_not',
};
const JOINED = 'person_id_override_properties_joined';

function emptyState(): State {
  return {
    hog: [
      { id: 'geo-1', name: 'GeoIP', enabled: true, template: { id: 'template-geoip' } },
    ],
    project: {
      id: Number(PROJECT),
      test_account_filters: [{ ...ORG_FILTER }],
      modifiers: null,
    },
    cohorts: [{ id: 1, name: 'Internal / Test users', filters: { properties: {} } }],
    alerts: [{ id: 'a-1', name: 'Exceptions on site' }],
    insights: [],
  };
}

/** A stand-in for the PostHog REST endpoints the script calls. */
function fakePostHog(
  state: State,
  opts: {
    fail?: (method: string, path: string, body: Json | undefined) => number | null;
    pageSize?: number;
  } = {}
) {
  const calls: Call[] = [];
  let next = 100;
  const json = (status: number, value: unknown) =>
    new Response(JSON.stringify(value), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  const page = (url: URL, rows: Json[]) => {
    const size = opts.pageSize ?? 100;
    const offset = Number(url.searchParams.get('offset') ?? 0);
    const more = offset + size < rows.length;
    const nextUrl = new URL(url);
    nextUrl.searchParams.set('offset', String(offset + size));
    return json(200, {
      results: rows.slice(offset, offset + size),
      next: more ? nextUrl.toString() : null,
    });
  };
  const fetch = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const auth = new Headers(init.headers).get('authorization');
    calls.push({ method, url: url.toString(), auth, body });
    if (url.origin !== BASE || auth !== `Bearer ${KEY}`) {
      return json(401, { detail: 'Invalid personal API key.' });
    }
    const path = url.pathname;
    const failed = opts.fail?.(method, path, body);
    if (failed) return json(failed, { type: 'server_error', detail: `refused ${KEY}` });
    const env = `/api/environments/${PROJECT}`;
    const proj = `/api/projects/${PROJECT}`;
    if (path === `${env}/hog_functions/` && method === 'GET') return page(url, state.hog);
    if (path === `${env}/hog_functions/` && method === 'POST') {
      const made = { id: `hog-${next++}`, ...body, template: { id: body?.template_id } };
      state.hog.push(made);
      return json(201, made);
    }
    if (path === `${proj}/` && method === 'GET') return json(200, state.project);
    if (path === `${proj}/` && method === 'PATCH') {
      Object.assign(state.project, body);
      return json(200, state.project);
    }
    if (path === `${proj}/cohorts/` && method === 'GET') return page(url, state.cohorts);
    if (path === `${proj}/cohorts/` && method === 'POST') {
      const made = { id: next++, ...body };
      state.cohorts.push(made);
      return json(201, made);
    }
    const cohort = path.match(new RegExp(`^${proj}/cohorts/(\\d+)/$`));
    if (cohort && method === 'PATCH') {
      const found = state.cohorts.find((c) => c.id === Number(cohort[1]));
      if (!found) return json(404, { detail: 'Not found.' });
      Object.assign(found, body);
      return json(200, found);
    }
    if (path === `${proj}/alerts/` && method === 'GET') return page(url, state.alerts);
    if (path === `${proj}/alerts/` && method === 'POST') {
      const made = { id: `alert-${next++}`, ...body };
      state.alerts.push(made);
      return json(201, made);
    }
    if (path === `${proj}/insights/` && method === 'GET') {
      const search = url.searchParams.get('search') ?? '';
      return page(
        url,
        state.insights.filter((i) => String(i.name).includes(search))
      );
    }
    if (path === `${proj}/insights/` && method === 'POST') {
      const made = { id: next++, ...body };
      state.insights.push(made);
      return json(201, made);
    }
    if (path === '/api/users/@me/' && method === 'GET') {
      return json(200, { id: 7, email: 'owner@example.com' });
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

const writes = (calls: Call[]) => calls.filter((c) => c.method !== 'GET');

/** The current state as plan() reads it, from a fake's state. */
const currentOf = (s: State) => ({
  transformations: s.hog,
  testAccountFilters: s.project.test_account_filters,
  modifiers: s.project.modifiers ?? {},
  cohorts: s.cohorts,
  alerts: s.alerts,
  insights: s.insights,
});

test('plan creates everything that is missing and keeps what is there', () => {
  const actions = plan(currentOf(emptyState()), desiredState());
  const by = (step: string, op: string) =>
    actions.filter((a) => a.step === step && a.op === op);
  assert.equal(by('transformation', 'create').length, 1);
  assert.equal(
    by('transformation', 'create')[0].body?.template_id,
    'template-bot-detection'
  );
  assert.equal(by('cohort', 'create').length, 15);
  assert.equal(by('alert', 'create').length, 1);
  const [filters] = by('filters', 'patch');
  assert.deepEqual(filters.body?.test_account_filters, [ORG_FILTER, READERS]);
  const [mode] = by('modifiers', 'patch');
  assert.deepEqual(mode.body, { modifiers: { personsOnEventsMode: JOINED } });
  // The mode is set before the filter that needs it.
  const steps = actions.map((a) => a.step);
  assert.ok(steps.indexOf('modifiers') < steps.indexOf('filters'));
  assert.ok(actions.every((a) => ['create', 'patch', 'keep'].includes(a.op)));
});

test('the fifteen cohorts each match one person property exactly', () => {
  const cohorts = desiredState().cohorts;
  assert.equal(new Set(cohorts.map((c) => c.name)).size, 15);
  const automated = cohorts.find((c) => c.name === 'Automated visitors');
  assert.deepEqual(automated?.filters, {
    properties: {
      type: 'OR',
      values: [
        {
          type: 'AND',
          values: [
            {
              key: 'visitor_kind',
              type: 'person',
              value: ['automated'],
              operator: 'exact',
            },
          ],
        },
      ],
    },
  });
  const direct = cohorts.find((c) => c.name === 'Came directly');
  assert.deepEqual(direct?.filters.properties.values[0].values[0].value, [
    'direct or apps',
  ]);
});

test('plan leaves identical things untouched, even with fields PostHog adds', () => {
  const desired = desiredState();
  const state = emptyState();
  state.hog.push({
    id: 'bot-1',
    name: 'Filter Bot Events',
    enabled: true,
    template: { id: 'template-bot-detection' },
  });
  state.project.test_account_filters = [{ ...READERS }, ORG_FILTER];
  state.project.modifiers = { personsOnEventsMode: JOINED, inCohortVia: 'subquery' };
  for (const [i, c] of desired.cohorts.entries()) {
    const props = c.filters.properties;
    state.cohorts.push({
      id: 200 + i,
      name: c.name,
      is_calculating: false,
      filters: {
        properties: {
          ...props,
          values: props.values.map((g: Json) => ({
            ...g,
            values: g.values.map((leaf: Json) => ({
              ...leaf,
              negation: false,
              bytecode: ['_H'],
            })),
          })),
        },
      },
    });
  }
  state.alerts.push({ id: 'a-2', name: 'No page views in a day' });
  const actions = plan(currentOf(state), desired);
  assert.deepEqual(
    actions.filter((a) => a.op !== 'keep'),
    []
  );
});

test('plan patches a cohort whose filter differs, by its id, and nothing else', () => {
  const desired = desiredState();
  const state = emptyState();
  for (const [i, c] of desired.cohorts.entries()) {
    state.cohorts.push({
      id: 200 + i,
      name: c.name,
      filters: structuredClone(c.filters),
    });
  }
  const regulars = state.cohorts.find((c) => c.name === 'Regulars')!;
  regulars.filters.properties.values[0].values[0].value = ['came-back'];
  const blog = state.cohorts.find((c) => c.name === 'Blog readers')!;
  blog.filters.properties.values[0].values[0].negation = true;
  const actions = plan(currentOf(state), desired).filter((a) => a.step === 'cohort');
  const changed = actions.filter((a) => a.op !== 'keep');
  assert.deepEqual(
    changed.map((a) => [a.op, a.name, a.id]),
    [
      ['patch', 'Regulars', regulars.id],
      ['patch', 'Blog readers', blog.id],
    ]
  );
  assert.deepEqual(changed[0].body, {
    filters: desired.cohorts.find((c) => c.name === 'Regulars')!.filters,
  });
});

test('an existing transformation or alert is left alone however it is set up', () => {
  const state = emptyState();
  state.hog.push({
    id: 'bot-1',
    name: 'my own bot filter',
    enabled: false,
    template: { id: 'template-bot-detection' },
  });
  state.alerts.push({ id: 'a-2', name: 'No page views in a day', enabled: false });
  const actions = plan(currentOf(state), desiredState());
  const t = actions.filter((a) => a.step === 'transformation');
  const al = actions.filter((a) => a.step === 'alert');
  assert.deepEqual(
    t.map((a) => a.op),
    ['keep']
  );
  assert.deepEqual(
    al.map((a) => a.op),
    ['keep']
  );
});

test('plan replaces its own old filter entries and keeps every other entry and cohort', () => {
  const state = emptyState();
  const custom = {
    key: '$host',
    type: 'event',
    value: ['localhost'],
    operator: 'is_not',
  };
  const eventKind = {
    key: 'visitor_kind',
    type: 'event',
    value: ['x'],
    operator: 'exact',
  };
  state.project.test_account_filters = [
    ORG_FILTER,
    OLD_KIND,
    custom,
    OLD_MINE,
    eventKind,
  ];
  state.cohorts.push({
    id: 9,
    name: 'Somebody else’s cohort',
    filters: { properties: {} },
  });
  const actions = plan(currentOf(state), desiredState());
  assert.ok(actions.every((a) => a.name !== 'Somebody else’s cohort'));
  const [filters] = actions.filter((a) => a.step === 'filters');
  assert.equal(filters.op, 'patch');
  assert.deepEqual(filters.body?.test_account_filters, [
    ORG_FILTER,
    custom,
    eventKind,
    READERS,
  ]);
  assert.deepEqual(filters.removes, [OLD_KIND, OLD_MINE]);
  assert.deepEqual(filters.adds, [READERS]);
});

test('a present reader entry is not added twice; a stray old entry beside it is still removed', () => {
  const state = emptyState();
  state.project.test_account_filters = [ORG_FILTER, { ...READERS }];
  const keep = plan(currentOf(state), desiredState()).find((a) => a.step === 'filters');
  assert.equal(keep?.op, 'keep');

  state.project.test_account_filters = [ORG_FILTER, { ...READERS }, OLD_MINE];
  const patch = plan(currentOf(state), desiredState()).find((a) => a.step === 'filters');
  assert.equal(patch?.op, 'patch');
  assert.deepEqual(patch?.body?.test_account_filters, [ORG_FILTER, READERS]);
  assert.deepEqual(patch?.adds, []);
});

test('the persons mode is set once, keeping the other modifiers', () => {
  const state = emptyState();
  state.project.modifiers = {
    personsOnEventsMode: 'person_id_override_properties_on_events',
    bounceRatePageViewMode: 'count_pageviews',
  };
  const [mode] = plan(currentOf(state), desiredState()).filter(
    (a) => a.step === 'modifiers'
  );
  assert.equal(mode.op, 'patch');
  assert.deepEqual(mode.body, {
    modifiers: { personsOnEventsMode: JOINED, bounceRatePageViewMode: 'count_pageviews' },
  });

  state.project.modifiers = { personsOnEventsMode: JOINED, bounceRatePageViewMode: 'x' };
  const [kept] = plan(currentOf(state), desiredState()).filter(
    (a) => a.step === 'modifiers'
  );
  assert.equal(kept.op, 'keep');
});

test('plan skips a step whose current state could not be read', () => {
  const actions = plan(
    {
      transformations: null,
      testAccountFilters: null,
      modifiers: null,
      cohorts: null,
      alerts: [],
      insights: null,
    },
    desiredState()
  );
  assert.deepEqual(actions, []);
});

test('a dry run reads, prints the intended changes and writes nothing', async () => {
  const state = emptyState();
  const ph = fakePostHog(state);
  const { code, text } = await run(['--project', PROJECT], ph.fetch);
  assert.equal(code, 0);
  assert.deepEqual(writes(ph.calls), []);
  assert.ok(ph.calls.length > 0);
  assert.ok(ph.calls.every((c) => c.auth === `Bearer ${KEY}`));
  assert.match(text, /Filter Bot Events/);
  assert.match(text, /visitor_kind exact reader/);
  assert.match(text, /person_id_override_properties_joined/);
  assert.match(text, /Regulars/);
  assert.match(text, /No page views in a day/);
  assert.match(text, /dry run/i);
  assert.ok(!text.includes(KEY));
  assert.deepEqual(state, emptyState());
  // The settings as they were, on one line, to put back by hand.
  const line = text.split('\n').find((l) => l.startsWith('before: '));
  assert.deepEqual(JSON.parse(line!.slice('before: '.length)), {
    test_account_filters: [ORG_FILTER],
    modifiers: null,
  });
});

test('--apply creates what is missing, wires the alert to the new insight and the caller, and a second run writes nothing', async () => {
  const state = emptyState();
  const ph = fakePostHog(state, { pageSize: 4 });
  const first = await run(['--project', PROJECT, '--apply'], ph.fetch);
  assert.equal(first.code, 0, first.text);
  assert.ok(writes(ph.calls).every((c) => c.method === 'POST' || c.method === 'PATCH'));

  const bot = state.hog.find((h) => h.template?.id === 'template-bot-detection');
  assert.equal(bot?.name, 'Filter Bot Events');
  assert.equal(bot?.enabled, true);
  assert.equal(bot?.type, 'transformation');
  assert.equal(state.cohorts.length, 16);
  assert.deepEqual(state.project.test_account_filters, [ORG_FILTER, READERS]);
  assert.deepEqual(state.project.modifiers, { personsOnEventsMode: JOINED });

  const insight = state.insights.find(
    (i) => i.name === 'Page views per day (capture check)'
  );
  assert.ok(insight);
  assert.equal(insight.query.source.series[0].event, '$pageview');
  assert.equal(insight.query.source.filterTestAccounts, false);
  const alert = state.alerts.find((a) => a.name === 'No page views in a day');
  assert.equal(alert?.insight, insight.id);
  assert.deepEqual(alert?.subscribed_users, [7]);
  assert.deepEqual(alert?.threshold, {
    configuration: { type: 'absolute', bounds: { lower: 1 } },
  });
  assert.equal(alert?.calculation_interval, 'daily');
  assert.equal(alert?.enabled, true);

  const before = ph.calls.length;
  const second = await run(['--project', PROJECT, '--apply'], ph.fetch);
  assert.equal(second.code, 0, second.text);
  assert.deepEqual(writes(ph.calls.slice(before)), []);
});

test('--apply prints the settings as they were before its first write, for a rollback', async () => {
  const state = emptyState();
  const ph = fakePostHog(state);
  const out: string[] = [];
  // What was printed when the first write went out.
  const atFirstWrite: { lines?: string[] } = {};
  const fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    if ((init.method ?? 'GET') !== 'GET') atFirstWrite.lines ??= [...out];
    return ph.fetch(input, init);
  }) as typeof globalThis.fetch;
  const push = (line: string) => out.push(line);
  const code = await main(['--project', PROJECT, '--apply'], {
    fetch,
    env: { POSTHOG_PERSONAL_API_KEY: KEY },
    log: push,
    error: push,
  });
  assert.equal(code, 0, out.join('\n'));
  assert.ok(atFirstWrite.lines, 'nothing was written');
  const line = atFirstWrite.lines.find((l) => l.startsWith('before: '));
  assert.ok(line, out.join('\n'));
  assert.deepEqual(JSON.parse(line.slice('before: '.length)), {
    test_account_filters: [ORG_FILTER],
    modifiers: null,
  });
});

test('an insight left by an earlier run whose alert failed is reused, not made twice', async () => {
  const state = emptyState();
  state.insights.push({ id: 55, name: 'Page views per day (capture check)' });
  const ph = fakePostHog(state);
  const { code } = await run(['--project', PROJECT, '--apply'], ph.fetch);
  assert.equal(code, 0);
  assert.equal(state.insights.length, 1);
  assert.equal(
    state.alerts.find((a) => a.name === 'No page views in a day')?.insight,
    55
  );
  assert.ok(!ph.calls.some((c) => c.method === 'POST' && c.url.endsWith('/insights/')));
});

test('a failing step is reported and the others still run; the key is never printed', async () => {
  const state = emptyState();
  const ph = fakePostHog(state, {
    fail: (method, path) =>
      (method === 'GET' && path.endsWith('/cohorts/')) ||
      (method === 'POST' && path.endsWith('/alerts/'))
        ? 500
        : null,
  });
  const { code, text } = await run(['--project', PROJECT, '--apply'], ph.fetch);
  assert.equal(code, 1);
  assert.match(text, /cohorts.*HTTP 500/);
  assert.match(text, /No page views in a day.*HTTP 500/);
  assert.ok(!text.includes(KEY), text);
  assert.ok(state.hog.some((h) => h.template?.id === 'template-bot-detection'));
  assert.deepEqual(state.project.test_account_filters, [ORG_FILTER, READERS]);
  assert.ok(!ph.calls.some((c) => c.method === 'POST' && c.url.endsWith('/cohorts/')));
  assert.ok(!ph.calls.some((c) => c.method === 'DELETE'));
});

test('when the persons mode is refused the reader filter is not written, so PostHog never hides history', async () => {
  const state = emptyState();
  const ph = fakePostHog(state, {
    fail: (method, _path, body) => (method === 'PATCH' && body?.modifiers ? 400 : null),
  });
  const { code, text } = await run(['--project', PROJECT, '--apply'], ph.fetch);
  assert.equal(code, 1);
  assert.match(text, /person_id_override_properties_joined.*HTTP 400/);
  assert.match(text, /test account filters.*skipped/);
  assert.deepEqual(state.project.test_account_filters, [ORG_FILTER]);
  assert.equal(state.cohorts.length, 16);
});

test('without a project id or a key it asks PostHog nothing', async () => {
  const ph = fakePostHog(emptyState());
  assert.equal((await run([], ph.fetch)).code, 2);
  assert.equal((await run(['--project', '12a'], ph.fetch)).code, 2);
  assert.equal((await run(['--project', PROJECT, '--force'], ph.fetch)).code, 2);
  const noKey = await run(['--project', PROJECT], ph.fetch, {});
  assert.equal(noKey.code, 1);
  assert.match(noKey.text, /POSTHOG_PERSONAL_API_KEY/);
  assert.deepEqual(ph.calls, []);
});
