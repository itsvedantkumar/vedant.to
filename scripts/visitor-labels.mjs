#!/usr/bin/env node
// Recounts every visitor's kind from raw events and, with --apply, stores it
// on the PostHog person (docs/visitors.md). Run once after the visit-time
// labels ship, to label everyone seen before them; run without --apply at any
// time as an audit: it prints how many stored labels the raw events disagree
// with, and the numbers the dashboard should show for a range.
//
//   node scripts/visitor-labels.mjs --project <id> [--range 90d] [--apply]
//
// The Recount rule, per visitor id, over all its events:
//   owner  the `owner` of its latest stamped event (a server page view or a
//          report that carries a `kind`), as the visit reads the mark now;
//          an id never stamped falls back to the legacy person flag
//          `$internal_or_test_user`;
//   'c'    a click, or a report saying `did = 'c'`;
//   's'    two script page views, two server page views, two days, a report
//          saying `did = 's'`, or, for an id with no report at all (history
//          from before reports), 30 s from the first activity to the last;
//   network the stored `net_kind`.
// `kindOf` (lib/visitors/kind.mjs), the server's own rule at the visit, turns
// these into the kind. It also lists the stamped ids holding `net_ip` but no
// `net_kind`: their network lookup never answered.
//
// --apply sends, through the capture API with the project's public token, one
// `$set` per person whose labels change: `visitor_kind`; `scripted` when the
// page script ran (never turned off once on); `your_wifi` where the old label
// said "probably you"; the facts the person lacks, from its latest event that
// has each; and `$unset` of the old labels `visitor_mine`, `visitor_why` and
// `visitor_script`. Nothing is deleted, and a person already right gets nothing,
// so a second run sends nothing (once PostHog has taken the first, a few
// minutes). Run it with POSTHOG_PERSONAL_API_KEY set from your secret store
// to the personal key. Ids are printed as their last 8 characters: the
// first 8 of a UUIDv7 are its time, shared by ids made within a minute.

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { didMax, kindOf } from '../lib/visitors/kind.mjs';

/** PostHog Cloud US: the app and its ingestion (lib/posthog/capture.ts `BATCH_URL`). */
const APP = 'https://us.posthog.com';
const BATCH_URL = 'https://us.i.posthog.com/batch/';
const QUERY_TIMEOUT_MS = 60_000;
const CALL_TIMEOUT_MS = 15_000;
const ROW_LIMIT = 20_000;
const BATCH_SIZE = 500;
/** Differing ids listed by name, beyond every one that involves the owner. */
const LISTED = 30;

const USAGE =
  'usage: node scripts/visitor-labels.mjs --project <id> [--range today|7d|30d|90d|12m] [--apply]';

/**
 * Where each dashboard range starts, as `WINDOWS` in lib/posthog/query.ts says
 * (tests/visitor-labels-script.test.ts holds them equal).
 * @type {Record<string, string>}
 */
export const RANGE_STARTS = {
  today: 'toStartOfDay(now())',
  '7d': 'now() - INTERVAL 7 DAY',
  '30d': 'now() - INTERVAL 30 DAY',
  '90d': 'now() - INTERVAL 90 DAY',
  '12m': 'now() - INTERVAL 365 DAY',
};

/** Never the server's own label saves, never a local test build (lib/visitors/query.ts `REAL`). */
const REAL =
  "properties.$lib != 'site-server' AND NOT (properties.$host LIKE 'localhost%' OR properties.$host LIKE '127.0.0.1%')";

/** What counts as a visit (lib/visitors/query.ts `ACTIVITY`). */
const ACT = "event IN ('$pageview', '$pageleave', '$autocapture', 'server_pageview')";

/** An event the server labelled at the visit: it carries `kind` and `owner`. */
const STAMPED =
  "event IN ('server_pageview', 'visitor_report') AND properties.kind IS NOT NULL AND properties.kind != ''";

/**
 * Facts a person may lack, filled from its latest event that has each:
 * [person property, event property, number].
 * @type {[string, string, boolean][]}
 */
const FACTS = [
  ['net_ip', '$ip', false],
  ['$raw_user_agent', '$raw_user_agent', false],
  ['$os', '$os', false],
  ['$os_version', '$os_version', false],
  ['$browser', '$browser', false],
  ['$browser_version', '$browser_version', true],
  ['$device_type', '$device_type', false],
  ['$screen_width', '$screen_width', true],
  ['$screen_height', '$screen_height', true],
  ['$geoip_city_name', '$geoip_city_name', false],
  ['$geoip_subdivision_1_name', '$geoip_subdivision_1_name', false],
  ['$geoip_country_code', '$geoip_country_code', false],
  ['$geoip_country_name', '$geoip_country_name', false],
  ['$geoip_accuracy_radius', '$geoip_accuracy_radius', true],
  ['$geoip_postal_code', '$geoip_postal_code', false],
  ['$geoip_latitude', '$geoip_latitude', true],
  ['$geoip_longitude', '$geoip_longitude', true],
  ['edge_city', 'edge_city', false],
  ['edge_region', 'edge_region', false],
  ['edge_country', 'edge_country', false],
  ['edge_postal', 'edge_postal', false],
  ['edge_lat', 'edge_lat', false],
  ['edge_lon', 'edge_lon', false],
  ['intl_zone', '$timezone', false],
];

/** The labels the census wrote, removed here. */
const OLD_LABELS = ['visitor_mine', 'visitor_why', 'visitor_script'];

/**
 * The evidence query's columns, in order; the facts are named by the person
 * property they fill.
 */
export const EVIDENCE_COLUMNS = [
  'id',
  'activity',
  'current',
  'currentViews',
  'views',
  'clicks',
  'serverViews',
  'days',
  'span',
  'reportedClicks',
  'reportedStays',
  'stamped',
  'lastOwner',
  'scriptEvents',
  'reports',
  ...FACTS.map(([key]) => key),
];

/** The persons query's columns, in order. */
export const PERSON_COLUMNS = [
  'id',
  'visitor_kind',
  '$internal_or_test_user',
  'net_kind',
  'scripted',
  'your_wifi',
  ...OLD_LABELS,
  ...FACTS.map(([key]) => key),
];

/**
 * One row per id with any activity, over all its events: the counts the
 * Recount rule reads and the latest of each fact. `current` is 1 when its last
 * activity is inside `range`. Script events of any name count for `scripted`.
 * @param {string | undefined} range a key of RANGE_STARTS
 */
function evidenceSql(range) {
  const current = range ? `maxIf(timestamp, ${ACT}) >= ${RANGE_STARTS[range]}` : '0';
  const facts = FACTS.map(([, prop, number]) => {
    const value = number ? `toFloat(properties.${prop})` : `properties.${prop}`;
    const has = number
      ? `${value} IS NOT NULL`
      : `${value} IS NOT NULL AND ${value} != ''`;
    return `argMaxIf(${value}, timestamp, ${has})`;
  });
  const columns = [
    'distinct_id',
    `countIf(${ACT})`,
    `toInt(${current})`,
    range ? `countIf(event = '$pageview' AND timestamp >= ${RANGE_STARTS[range]})` : '0',
    "countIf(event = '$pageview')",
    "countIf(event = '$autocapture')",
    "countIf(event = 'server_pageview')",
    `uniqIf(toDate(timestamp), ${ACT})`,
    `dateDiff('second', minIf(timestamp, ${ACT}), maxIf(timestamp, ${ACT}))`,
    "countIf(event = 'visitor_report' AND properties.did = 'c')",
    "countIf(event = 'visitor_report' AND properties.did = 's')",
    `countIf(${STAMPED})`,
    `argMaxIf(toString(properties.owner), timestamp, ${STAMPED})`,
    "countIf(properties.$lib = 'web')",
    "countIf(event = 'visitor_report')",
    ...facts,
  ];
  return `SELECT ${columns.join(', ')} FROM events WHERE (${ACT} OR event = 'visitor_report' OR properties.$lib = 'web') AND ${REAL} GROUP BY distinct_id HAVING countIf(${ACT}) > 0 ORDER BY maxIf(timestamp, ${ACT}) DESC LIMIT ${ROW_LIMIT}`;
}

const PERSONS_SQL = `SELECT distinct_id, ${PERSON_COLUMNS.slice(1)
  .map((key) => `toString(person.properties.${key})`)
  .join(', ')} FROM person_distinct_ids LIMIT ${ROW_LIMIT}`;

/**
 * @typedef {Record<string, any>} Row  a query row by column name
 * @typedef {import('../lib/visitors/kind.mjs').VisitorKind} VisitorKind
 * @typedef {import('../lib/visitors/kind.mjs').Did} Did
 * @typedef {{
 *   id: string,
 *   stored: string,
 *   kind: VisitorKind,
 *   why: string,
 *   current: boolean,
 *   currentViews: number,
 *   lost: boolean,
 *   set: Record<string, unknown>,
 *   unset: string[],
 * }} Verdict
 */

/** A stored value PostHog holds as nothing. @param {unknown} v */
const blank = (v) => v === null || v === undefined || v === '';

/**
 * The kind the raw events give one id, and the changes that store it with
 * the facts the person lacks.
 * @param {Row} e evidence row
 * @param {Row | undefined} p person row; none when PostHog has no person yet
 * @returns {Verdict}
 */
function verdictOf(e, p = {}) {
  const n = (/** @type {string} */ key) => Number(e[key] ?? 0);
  /** @type {Did} */
  let did = n('clicks') > 0 || n('reportedClicks') > 0 ? 'c' : '';
  // The span is wall clock; a reporting browser's stay is 30 visible seconds,
  // which only its reports know.
  if (
    n('views') >= 2 ||
    n('serverViews') >= 2 ||
    n('days') >= 2 ||
    (n('reports') === 0 && n('span') >= 30) ||
    n('reportedStays') > 0
  ) {
    did = didMax(did, 's');
  }
  const stamped = n('stamped') > 0;
  const owner = stamped ? e.lastOwner === 'true' : p.$internal_or_test_user === 'true';
  const network = blank(p.net_kind) ? null : p.net_kind;
  const kind = kindOf({ owner, network, did });

  /** @type {Record<string, unknown>} */
  const set = {};
  if (p.visitor_kind !== kind) set.visitor_kind = kind;
  const scripted = n('scriptEvents') > 0 || n('reports') > 0;
  if (p.scripted !== 'true' && (blank(p.scripted) || scripted)) set.scripted = scripted;
  if (kind !== 'you' && p.visitor_mine === 'probably you' && p.your_wifi !== 'true') {
    set.your_wifi = true;
  }
  for (const [key] of FACTS) {
    if (blank(p[key]) && !blank(e[key])) set[key] = e[key];
  }
  return {
    id: e.id,
    stored: blank(p.visitor_kind) ? '(none)' : printable(p.visitor_kind),
    kind,
    why: owner
      ? stamped
        ? 'owner mark'
        : 'legacy flag'
      : network === null
        ? 'no network'
        : printable(network),
    current: n('current') > 0,
    currentViews: n('currentViews'),
    lost: stamped && !blank(p.net_ip) && network === null,
    set,
    unset: OLD_LABELS.filter((key) => p[key] !== null && p[key] !== undefined),
  };
}

/**
 * A stored label or network as it may be printed: any browser can write one
 * with the public token, so words no label ever had (control characters, long
 * texts) are `(other)`.
 * @param {string} v
 */
const printable = (v) => (/^[a-z -]{1,20}$/.test(v) ? v : '(other)');

/** The end of an id, as printed. @param {string} id */
const tail = (id) => id.slice(-8).replace(/[^\w.-]/g, '?');

/** A refused or odd PostHog answer: the status and PostHog's short reason. */
class PostHogError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'PostHogError';
  }
}

/**
 * @param {Response} res
 * @returns {Promise<any>}
 */
async function answer(res) {
  /** @type {any} */
  let parsed = null;
  try {
    parsed = await res.json();
  } catch {
    // Named below by status alone.
  }
  if (!res.ok) {
    const detail = typeof parsed?.detail === 'string' ? `: ${parsed.detail}` : '';
    throw new PostHogError(`HTTP ${res.status}${detail}`.slice(0, 300));
  }
  if (!parsed || typeof parsed !== 'object') throw new PostHogError('unexpected answer');
  return parsed;
}

/** Kinds in the order they are printed, then any older stored value. */
const KIND_ORDER = ['reader', 'quick look', 'automated', 'you'];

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

  /** @type {Record<string, string>} */
  const flags = {};
  let apply = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--apply') apply = true;
    else if ((args[i] === '--project' || args[i] === '--range') && i + 1 < args.length) {
      flags[args[i]] = args[++i];
    } else {
      error(USAGE);
      return 2;
    }
  }
  const project = flags['--project'];
  const range = flags['--range'];
  if (
    !project ||
    !/^\d{1,12}$/.test(project) ||
    (range !== undefined && !Object.hasOwn(RANGE_STARTS, range))
  ) {
    error(USAGE);
    return 2;
  }
  const key = env.POSTHOG_PERSONAL_API_KEY;
  if (!key) {
    error('POSTHOG_PERSONAL_API_KEY must be set');
    return 1;
  }

  /** @type {string | null} */
  let token = null;
  /** Why a call failed, never the key or the token. @param {unknown} err */
  const why = (err) => {
    const text = !(err instanceof Error)
      ? 'unknown error'
      : err.name === 'TimeoutError'
        ? 'timed out'
        : err.message;
    const hidden = text.replaceAll(key, '[key]');
    return token ? hidden.replaceAll(token, '[token]') : hidden;
  };

  /**
   * One HogQL query's rows, by column name; fresh, never PostHog's cached copy.
   * @param {string} sql
   * @param {string[]} columns
   * @returns {Promise<Row[]>}
   */
  const query = async (sql, columns) => {
    const res = await fetchImpl(`${APP}/api/projects/${project}/query/`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query: { kind: 'HogQLQuery', query: sql },
        refresh: 'force_blocking',
      }),
      cache: 'no-store',
      signal: AbortSignal.timeout(QUERY_TIMEOUT_MS),
    });
    const { results } = await answer(res);
    if (!Array.isArray(results)) throw new PostHogError('unexpected answer');
    if (results.length >= ROW_LIMIT)
      throw new PostHogError(`${ROW_LIMIT} rows or more; this script reads fewer`);
    return results.map((/** @type {unknown[]} */ row) =>
      Object.fromEntries(columns.map((name, i) => [name, row[i]]))
    );
  };

  let evidence;
  let persons;
  try {
    [evidence, persons] = await Promise.all([
      query(evidenceSql(range), EVIDENCE_COLUMNS),
      query(PERSONS_SQL, PERSON_COLUMNS),
    ]);
  } catch (err) {
    error(`reading PostHog: failed, ${why(err)}`);
    return 1;
  }

  const byId = new Map(persons.map((p) => [p.id, p]));
  const verdicts = evidence.map((e) => verdictOf(e, byId.get(e.id)));

  // Stored against recounted, per kind.
  /** @type {Map<string, [number, number]>} */
  const counts = new Map(KIND_ORDER.map((k) => [k, [0, 0]]));
  for (const v of verdicts) {
    const stored = counts.get(v.stored) ?? [0, 0];
    stored[0]++;
    counts.set(v.stored, stored);
    /** @type {[number, number]} */ (counts.get(v.kind))[1]++;
  }
  const width = Math.max(...[...counts.keys()].map((k) => k.length));
  log(`${'kind'.padEnd(width)}  stored  recounted`);
  for (const [kind, [stored, recounted]] of counts) {
    log(
      `${kind.padEnd(width)}  ${String(stored).padStart(6)}  ${String(recounted).padStart(9)}`
    );
  }

  const differ = verdicts.filter((v) => v.stored !== v.kind);
  log(`differ: ${differ.length} of ${verdicts.length} ids`);
  const owners = differ.filter((v) => v.stored === 'you' || v.kind === 'you');
  const others = differ.filter((v) => v.stored !== 'you' && v.kind !== 'you');
  for (const v of [...owners, ...others.slice(0, LISTED)]) {
    log(`  …${tail(v.id)}  ${v.stored} → ${v.kind} (${v.why})`);
  }
  if (others.length > LISTED) log(`  … ${others.length - LISTED} more`);

  // The stamp writes `net_ip` at every visit and `net_*` only when a lookup
  // answered; the relabel fills `net_ip` of older ids without one.
  const lost = verdicts.filter((v) => v.lost);
  log(`no network: ${lost.length} stamped ids have net_ip but no net_kind`);
  for (const v of lost.slice(0, LISTED)) log(`  …${tail(v.id)}`);
  if (lost.length > LISTED) log(`  … ${lost.length - LISTED} more`);

  if (range) {
    /** @param {VisitorKind} kind */
    const now = (kind) => verdicts.filter((v) => v.current && v.kind === kind).length;
    // The overview's visitors count only readers with a script page view in
    // the range, as PostHog's own unique-users trend does.
    const viewed = verdicts.filter(
      (v) => v.current && v.kind === 'reader' && v.currentViews > 0
    ).length;
    log(
      `${range}: ${now('reader')} readers (${viewed} with a page view) · ${now('quick look')} quick looks · ${now('automated')} automated · ${now('you')} yours`
    );
  }

  const updates = verdicts.filter((v) => Object.keys(v.set).length || v.unset.length);
  /** @type {Map<string, number>} */
  const changed = new Map();
  for (const v of updates) {
    for (const k of Object.keys(v.set)) changed.set(k, (changed.get(k) ?? 0) + 1);
    if (v.unset.length) changed.set('$unset', (changed.get('$unset') ?? 0) + 1);
  }
  if (updates.length === 0) {
    log(apply ? 'nothing to change' : 'dry run: nothing to change');
    return 0;
  }
  log(`changes: ${[...changed].map(([k, count]) => `${k} ${count}`).join(' · ')}`);
  if (!apply) {
    log(
      `dry run: nothing written; run again with --apply to update ${updates.length} ${updates.length === 1 ? 'person' : 'people'}`
    );
    return 0;
  }

  try {
    const res = await fetchImpl(`${APP}/api/projects/${project}/`, {
      headers: { Authorization: `Bearer ${key}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    const settings = await answer(res);
    if (typeof settings.api_token !== 'string' || !settings.api_token)
      throw new PostHogError('no api_token');
    token = settings.api_token;
  } catch (err) {
    error(`reading the project token: failed, ${why(err)}`);
    return 1;
  }

  let failed = false;
  const total = Math.ceil(updates.length / BATCH_SIZE);
  for (let b = 0; b < total; b++) {
    const part = updates.slice(b * BATCH_SIZE, (b + 1) * BATCH_SIZE);
    try {
      const res = await fetchImpl(BATCH_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          api_key: token,
          batch: part.map((v) => ({
            event: '$set',
            properties: {
              distinct_id: v.id,
              $set: v.set,
              ...(v.unset.length ? { $unset: v.unset } : {}),
              // The server's own write: no place from this machine's address,
              // and left out of every count (`REAL`).
              $geoip_disable: true,
              $lib: 'site-server',
            },
          })),
        }),
        cache: 'no-store',
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      });
      await answer(res);
      log(`batch ${b + 1} of ${total}: ${part.length} sent`);
    } catch (err) {
      failed = true;
      error(`batch ${b + 1} of ${total}: failed, ${why(err)}`);
    }
  }
  log('PostHog applies them within minutes; run again without --apply to check');
  return failed ? 1 : 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
