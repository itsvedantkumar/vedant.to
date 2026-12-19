#!/usr/bin/env node
// Sets up PostHog itself to count only readers (docs/visitors.md), so its own
// screens agree with admin → analytics:
//
//   1. the "Filter Bot Events" transformation, from PostHog's bot-detection
//      template with its defaults (known bot user agents and bot addresses
//      dropped, events without a user agent kept);
//   2. person properties read as they are when a chart runs, not as they were
//      when each event arrived (the project's `personsOnEventsMode` modifier,
//      other modifiers kept): a visitor is labelled at the visit, often just
//      after its first event, and the relabel script labels every older one;
//   3. one test-account filter entry, person visitor_kind is exactly "reader",
//      in place of the earlier visitor_kind and visitor_mine entries; every
//      other entry is kept. It is written only once step 2 holds: without it
//      the entry would hide every event that arrived before its label;
//   4. fifteen cohorts, one per group the admin page labels people with;
//   5. an alert that emails when a day passes without a page view, on a new
//      daily page-view insight, subscribed to the key's own user.
//
//   node scripts/posthog-setup.mjs --project <id> [--apply]
//
// Run it through the secrets catalog with POSTHOG_PERSONAL_API_KEY mapped to
// the personal key. It first prints the current filters and modifiers on one
// line, to put back if the change is rolled back; without --apply it then
// prints what it would change, writing nothing. It only adds or patches: nothing is
// deleted but its own earlier filter entries, and an existing bot-filter
// transformation or alert of that name is left as it is, even when set up
// differently. A step that fails is printed and the others still run, so it is
// safe to run again; the exit code is then 1.
//
// PostHog REST API: hog_functions (environments), projects, cohorts,
// insights, alerts and users/@me.

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** PostHog Cloud US, where the project lives (lib/posthog/query.ts `POSTHOG_APP_URL`). */
const BASE = 'https://us.posthog.com';
const CALL_TIMEOUT_MS = 15_000;
const MAX_PAGES = 50;

const USAGE = 'usage: node scripts/posthog-setup.mjs --project <id> [--apply]';

const TEMPLATE_ID = 'template-bot-detection';
const ALERT_NAME = 'No page views in a day';
const INSIGHT_NAME = 'Page views per day (capture check)';

/** PostHog's "use person properties as of running the query". */
const PERSONS_MODE = 'person_id_override_properties_joined';

/** Test-account filter entries this script owns: written before, replaced now. */
const OWN_FILTER_KEYS = ['visitor_kind', 'visitor_mine'];

/** [cohort name, person property, value] */
const COHORTS = [
  ['Automated visitors', 'visitor_kind', 'automated'],
  ['Regulars', 'visitor_loyalty', 'regular'],
  ['Came back', 'visitor_loyalty', 'came-back'],
  ['First-timers', 'visitor_loyalty', 'first-time'],
  ['Blog readers', 'visitor_reads', 'blog'],
  ['Daily readers', 'visitor_reads', 'daily'],
  ['Home page only', 'visitor_reads', 'home'],
  ['Read to the end', 'visitor_depth', 'end'],
  ['Glanced', 'visitor_depth', 'glance'],
  ['On mobile data', 'net_kind', 'mobile'],
  ['On a home or office line', 'net_kind', 'line'],
  ['Behind a VPN or relay', 'net_kind', 'vpn'],
  ['Found via search', 'visitor_source', 'search'],
  ['Found via social', 'visitor_source', 'social'],
  ['Came directly', 'visitor_source', 'direct or apps'],
];

/**
 * @typedef {Record<string, any>} Json
 * @typedef {{ key: string, type: string, value: unknown, operator?: string, negation?: boolean }} Filter
 * @typedef {{
 *   transformation: Json,
 *   modifiers: Json,
 *   testAccountFilters: Filter[],
 *   cohorts: { name: string, filters: Json }[],
 *   alert: { name: string, insight: Json, body: Json },
 * }} Desired
 * @typedef {{
 *   transformations: Json[] | null,
 *   testAccountFilters: Filter[] | null,
 *   modifiers: Json | null,
 *   cohorts: Json[] | null,
 *   alerts: Json[] | null,
 *   insights: Json[] | null,
 * }} Current  null: that part could not be read, so its step is skipped
 * @typedef {{
 *   step: 'transformation' | 'modifiers' | 'filters' | 'cohort' | 'alert',
 *   op: 'create' | 'patch' | 'keep',
 *   name: string,
 *   id?: string | number,
 *   body?: Json,
 *   adds?: Filter[],
 *   removes?: Filter[],
 *   insight?: Json,
 *   insightId?: string | number | null,
 *   note?: string,
 * }} Action
 */

/** What PostHog should hold once the script has run. @returns {Desired} */
export function desiredState() {
  return {
    transformation: {
      type: 'transformation',
      name: 'Filter Bot Events',
      template_id: TEMPLATE_ID,
      enabled: true,
      // The template's own defaults, given explicitly.
      inputs: {
        userAgent: { value: '$raw_user_agent' },
        filterKnownBotUserAgents: { value: true },
        customBotPatterns: { value: '' },
        filterKnownBotIps: { value: true },
        customIpPrefixes: { value: '' },
        keepUndefinedUseragent: { value: 'Yes' },
      },
    },
    modifiers: { personsOnEventsMode: PERSONS_MODE },
    testAccountFilters: [
      { key: 'visitor_kind', type: 'person', value: ['reader'], operator: 'exact' },
    ],
    cohorts: COHORTS.map(([name, key, value]) => ({
      name,
      filters: {
        properties: {
          type: 'OR',
          values: [
            {
              type: 'AND',
              values: [{ key, type: 'person', value: [value], operator: 'exact' }],
            },
          ],
        },
      },
    })),
    alert: {
      name: ALERT_NAME,
      insight: {
        name: INSIGHT_NAME,
        query: {
          kind: 'InsightVizNode',
          source: {
            kind: 'TrendsQuery',
            series: [{ kind: 'EventsNode', event: '$pageview', math: 'total' }],
            interval: 'day',
            dateRange: { date_from: '-30d' },
            filterTestAccounts: false,
          },
        },
      },
      // `insight` and `subscribed_users` are added when it is made.
      body: {
        name: ALERT_NAME,
        threshold: { configuration: { type: 'absolute', bounds: { lower: 1 } } },
        condition: { type: 'absolute_value' },
        config: {
          type: 'TrendsAlertConfig',
          series_index: 0,
          check_ongoing_interval: false,
        },
        calculation_interval: 'daily',
        enabled: true,
      },
    },
  };
}

/**
 * A cohort's filter in the terms that decide who is in it, without the fields
 * PostHog adds on save (bytecode, ids), so a saved copy compares equal.
 * @param {any} filters
 */
function cohortTerms(filters) {
  const props = filters?.properties;
  /** @param {any} node @returns {unknown} */
  const term = (node) =>
    Array.isArray(node?.values)
      ? { type: node.type, values: node.values.map(term) }
      : {
          key: node?.key,
          type: node?.type,
          operator: node?.operator ?? 'exact',
          negation: node?.negation === true,
          value: Array.isArray(node?.value) ? node.value : [node?.value],
        };
  return JSON.stringify(props ? term(props) : null);
}

/**
 * A filter entry in the terms that decide what it leaves out, so a saved copy
 * with fields PostHog adds compares equal.
 * @param {Filter} f
 */
const filterTerms = (f) =>
  JSON.stringify({
    key: f.key,
    type: f.type,
    operator: f.operator ?? 'exact',
    negation: f.negation === true,
    value: Array.isArray(f.value) ? f.value : [f.value],
  });

/** @param {Filter} f */
const ownFilter = (f) => f.type === 'person' && OWN_FILTER_KEYS.includes(f.key);

/**
 * The changes that take PostHog from `current` to `desired`, one per thing,
 * `keep` for what is already right. Never a removal, but of the script's own
 * earlier filter entries.
 * @param {Current} current
 * @param {Desired} desired
 * @returns {Action[]}
 */
export function plan(current, desired) {
  /** @type {Action[]} */
  const actions = [];

  if (current.transformations) {
    const name = desired.transformation.name;
    const found = current.transformations.find(
      (fn) =>
        !fn.deleted &&
        (fn.template?.id ?? fn.template_id) === desired.transformation.template_id
    );
    actions.push(
      found
        ? {
            step: 'transformation',
            op: 'keep',
            name,
            note: `exists as "${found.name}", ${found.enabled ? 'enabled' : 'disabled'}; left alone`,
          }
        : { step: 'transformation', op: 'create', name, body: desired.transformation }
    );
  }

  if (current.modifiers) {
    const name = 'persons on events mode';
    const want = desired.modifiers.personsOnEventsMode;
    const have = current.modifiers.personsOnEventsMode;
    actions.push(
      have === want
        ? { step: 'modifiers', op: 'keep', name }
        : {
            step: 'modifiers',
            op: 'patch',
            name,
            note: `to ${want}, was ${have ?? 'unset'}`,
            body: { modifiers: { ...current.modifiers, ...desired.modifiers } },
          }
    );
  }

  if (current.testAccountFilters) {
    const existing = current.testAccountFilters;
    const wanted = desired.testAccountFilters.map(filterTerms);
    // Only the script's own entries are replaced; any other is kept as it is.
    const removes = existing.filter(
      (have) => ownFilter(have) && !wanted.includes(filterTerms(have))
    );
    const adds = desired.testAccountFilters.filter(
      (want) => !existing.some((have) => filterTerms(have) === filterTerms(want))
    );
    actions.push(
      adds.length || removes.length
        ? {
            step: 'filters',
            op: 'patch',
            name: 'test account filters',
            adds,
            removes,
            body: {
              test_account_filters: [
                ...existing.filter((have) => !ownFilter(have)),
                ...desired.testAccountFilters,
              ],
            },
          }
        : { step: 'filters', op: 'keep', name: 'test account filters' }
    );
  }

  if (current.cohorts) {
    const live = current.cohorts.filter((c) => !c.deleted);
    for (const want of desired.cohorts) {
      const found = live.find((c) => c.name === want.name);
      if (!found) {
        actions.push({ step: 'cohort', op: 'create', name: want.name, body: want });
      } else if (cohortTerms(found.filters) !== cohortTerms(want.filters)) {
        actions.push({
          step: 'cohort',
          op: 'patch',
          name: want.name,
          id: found.id,
          body: { filters: want.filters },
        });
      } else {
        actions.push({ step: 'cohort', op: 'keep', name: want.name });
      }
    }
  }

  if (current.alerts && current.insights) {
    const { name, insight, body } = desired.alert;
    if (current.alerts.some((a) => a.name === name)) {
      actions.push({ step: 'alert', op: 'keep', name, note: 'exists; left alone' });
    } else {
      // An insight left by an earlier run whose alert failed is reused.
      const made = current.insights.find((i) => !i.deleted && i.name === insight.name);
      actions.push({
        step: 'alert',
        op: 'create',
        name,
        insight,
        insightId: made?.id ?? null,
        body,
      });
    }
  }

  return actions;
}

/** A refused or odd PostHog answer: the status and PostHog's short reason. */
class PostHogError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'PostHogError';
  }
}

/**
 * @param {typeof fetch} fetchImpl
 * @param {string} key
 */
function client(fetchImpl, key) {
  /**
   * @param {string} method
   * @param {string} url absolute, on BASE
   * @param {Json} [body]
   * @returns {Promise<any>}
   */
  const call = async (method, url, body) => {
    const res = await fetchImpl(url, {
      method,
      headers: {
        Authorization: `Bearer ${key}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      cache: 'no-store',
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    /** @type {any} */
    let parsed = null;
    try {
      parsed = await res.json();
    } catch {
      // Named below by status alone.
    }
    if (!res.ok) {
      const detail = typeof parsed?.detail === 'string' ? `: ${parsed.detail}` : '';
      const attr = typeof parsed?.attr === 'string' ? ` (${parsed.attr})` : '';
      throw new PostHogError(`HTTP ${res.status}${detail}${attr}`.slice(0, 300));
    }
    if (!parsed || typeof parsed !== 'object')
      throw new PostHogError('unexpected answer');
    return parsed;
  };

  /** Every row of a paginated list. @param {string} path @returns {Promise<Json[]>} */
  const list = async (path) => {
    /** @type {Json[]} */
    const rows = [];
    /** @type {string | null} */
    let url = `${BASE}${path}`;
    for (let i = 0; url && i < MAX_PAGES; i++) {
      const page = await call('GET', url);
      if (!Array.isArray(page.results)) throw new PostHogError('unexpected answer');
      rows.push(...page.results);
      url =
        typeof page.next === 'string' && page.next.startsWith(`${BASE}/`)
          ? page.next
          : null;
    }
    return rows;
  };

  return {
    /** @param {string} path */
    get: (path) => call('GET', `${BASE}${path}`),
    /** @param {string} path @param {Json} body */
    post: (path, body) => call('POST', `${BASE}${path}`, body),
    /** @param {string} path @param {Json} body */
    patch: (path, body) => call('PATCH', `${BASE}${path}`, body),
    list,
  };
}

/** @param {Filter} f */
const filterWords = (f) =>
  `${f.key} ${f.operator} ${(Array.isArray(f.value) ? f.value : [f.value]).join(' / ')}`;

/** One line saying what an action does. @param {Action} a */
function describe(a) {
  const what = a.step === 'cohort' ? `cohort "${a.name}"` : `${a.step} "${a.name}"`;
  if (a.op === 'keep') return `${what}: ${a.note ?? 'already right'}`;
  if (a.step === 'modifiers') return `${what}: set ${a.note}`;
  if (a.step === 'filters') {
    const parts = [
      ...(a.adds ?? []).map((f) => `add ${filterWords(f)}`),
      ...(a.removes ?? []).map((f) => `remove ${filterWords(f)}`),
    ];
    return `${what}: ${parts.join('; ')}`;
  }
  if (a.step === 'alert') {
    return `${what}: create, on ${a.insightId ? `existing insight ${a.insightId}` : `a new insight "${a.insight?.name}"`}`;
  }
  return `${what}: ${a.op === 'create' ? 'create' : 'patch its filter'}`;
}

/**
 * @param {string[]} args
 * @param {{
 *   fetch?: typeof fetch,
 *   env?: Record<string, string | undefined>,
 *   log?: (line: string) => void,
 *   error?: (line: string) => void,
 * }} [io]
 * @returns {Promise<number>} exit code
 */
export async function main(args, io = {}) {
  const fetchImpl = io.fetch ?? globalThis.fetch;
  const env = io.env ?? process.env;
  const log = io.log ?? console.log;
  const error = io.error ?? console.error;

  const at = args.indexOf('--project');
  const project = at === -1 ? undefined : args[at + 1];
  const apply = args.includes('--apply');
  const known = args.every(
    (a, i) => a === '--apply' || a === '--project' || i === at + 1
  );
  if (!project || !/^\d{1,12}$/.test(project) || !known) {
    error(USAGE);
    return 2;
  }
  const key = env.POSTHOG_PERSONAL_API_KEY;
  if (!key) {
    error('POSTHOG_PERSONAL_API_KEY must be set');
    return 1;
  }

  const api = client(fetchImpl, key);
  let failed = false;
  /** Prints why a step failed, never the key. @param {string} what @param {unknown} err */
  const fail = (what, err) => {
    failed = true;
    const why = !(err instanceof Error)
      ? 'unknown error'
      : err.name === 'TimeoutError'
        ? 'timed out'
        : err.message;
    error(`${what}: failed, ${why.replaceAll(key, '[key]')}`);
  };
  /**
   * @template T
   * @param {string} what
   * @param {() => Promise<T>} read
   * @returns {Promise<T | null>}
   */
  const attempt = async (what, read) => {
    try {
      return await read();
    } catch (err) {
      fail(what, err);
      return null;
    }
  };

  const envPath = `/api/environments/${project}`;
  const proj = `/api/projects/${project}`;
  const [transformations, settings, cohorts, alerts, insights] = await Promise.all([
    attempt('reading transformations', () =>
      api.list(`${envPath}/hog_functions/?type=transformation`)
    ),
    attempt('reading the project', () => api.get(`${proj}/`)),
    attempt('reading cohorts', () => api.list(`${proj}/cohorts/`)),
    attempt('reading alerts', () => api.list(`${proj}/alerts/`)),
    attempt('reading insights', () =>
      api.list(`${proj}/insights/?search=${encodeURIComponent(INSIGHT_NAME)}`)
    ),
  ]);
  let testAccountFilters = null;
  /** @type {Json | null} */
  let modifiers = null;
  if (settings) {
    const raw = settings.modifiers;
    if (
      Array.isArray(settings.test_account_filters) &&
      (raw == null || (typeof raw === 'object' && !Array.isArray(raw)))
    ) {
      testAccountFilters = settings.test_account_filters;
      // A project that never changed a modifier holds null.
      modifiers = raw ?? {};
    } else {
      fail(
        'reading the project',
        new PostHogError('no test_account_filters or modifiers')
      );
    }
  }

  const actions = plan(
    { transformations, testAccountFilters, modifiers, cohorts, alerts, insights },
    desiredState()
  );
  const changes = actions.filter((a) => a.op !== 'keep');

  // The settings as they were, on one line, to put back by hand on a rollback;
  // printed before any write.
  if (testAccountFilters) {
    log(
      `before: ${JSON.stringify({
        test_account_filters: testAccountFilters,
        modifiers: settings?.modifiers ?? null,
      })}`
    );
  }
  if (!apply) {
    for (const a of actions) log(describe(a));
    log(
      changes.length
        ? `dry run: nothing written; run again with --apply to make ${changes.length} change${changes.length === 1 ? '' : 's'}`
        : 'dry run: nothing to change'
    );
    return failed ? 1 : 0;
  }

  /** @type {number | null} */
  let me = null;
  // The reader filter hides what lacks a label unless labels are read as of
  // the query, so it waits for the mode.
  let modeHolds = true;
  for (const a of actions) {
    if (a.op === 'keep') {
      log(describe(a));
      continue;
    }
    const what = describe(a);
    if (a.step === 'filters' && !modeHolds) {
      failed = true;
      error(`${what}: skipped, the persons on events mode is not set`);
      continue;
    }
    try {
      if (a.step === 'transformation') {
        await api.post(`${envPath}/hog_functions/`, /** @type {Json} */ (a.body));
      } else if (a.step === 'modifiers') {
        modeHolds = false;
        const saved = await api.patch(`${proj}/`, /** @type {Json} */ (a.body));
        if (saved.modifiers?.personsOnEventsMode !== PERSONS_MODE)
          throw new PostHogError('the mode was not saved');
        modeHolds = true;
      } else if (a.step === 'filters') {
        await api.patch(`${proj}/`, /** @type {Json} */ (a.body));
      } else if (a.step === 'cohort' && a.op === 'create') {
        await api.post(`${proj}/cohorts/`, /** @type {Json} */ (a.body));
      } else if (a.step === 'cohort') {
        await api.patch(`${proj}/cohorts/${a.id}/`, /** @type {Json} */ (a.body));
      } else {
        let insightId = a.insightId;
        if (!insightId) {
          const made = await api.post(
            `${proj}/insights/`,
            /** @type {Json} */ (a.insight)
          );
          insightId = made.id;
        }
        if (me === null) {
          const user = await api.get('/api/users/@me/');
          if (typeof user.id !== 'number')
            throw new PostHogError('no user id from users/@me');
          me = user.id;
        }
        await api.post(`${proj}/alerts/`, {
          ...a.body,
          insight: insightId,
          subscribed_users: [me],
        });
      }
      log(`${what}: done`);
    } catch (err) {
      fail(what, err);
    }
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
