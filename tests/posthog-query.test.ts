// The PostHog query client and the analytics dashboard's queries: the request
// it sends, what it does with a failure, the fixed SQL templates (the range's
// window and whether V's own visits count are the only variables; ids travel
// as query values) and the mappers that turn rows into plain values.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { SITE_HOST } from '@/lib/constants';
import type { AnalyticsRange } from '@/lib/validation';
import {
  PostHogQueryError,
  type Audience,
  fetchFlow,
  fetchLive,
  fetchOverview,
  fetchPages,
  fetchProblems,
  fetchSources,
  flowSql,
  liveSql,
  mapFlow,
  mapLive,
  mapOverview,
  mapPages,
  mapPlaces,
  mapProblems,
  mapSources,
  mapTech,
  mapTotals,
  pagesSql,
  problemsSql,
  readDepthSql,
  runHogQL,
  sourcesSql,
  totalsSql,
  trendSql,
  visitsSql,
} from '@/lib/posthog/query';
import { changeOf, formatCount, formatDuration, niceMax } from '@/lib/posthog/format';

const ENV = { key: 'phx_test_key_123', projectId: '4242' };

type Call = { url: string; init: RequestInit };

function mockFetch(
  t: TestContext,
  respond: (call: Call) => Response | Promise<Response>
): Call[] {
  const calls: Call[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const call = { url: String(url), init };
    calls.push(call);
    return respond(call);
  });
  return calls;
}

/** Whitespace-insensitive, so a template may wrap its lines. */
const oneLine = (sql: string): string => sql.replace(/\s+/g, ' ').trim();

/** As oneLine, and a bracket's inner edge may take a line break too. */
const pinned = (sql: string): string =>
  oneLine(sql).replace(/\( /g, '(').replace(/ \)/g, ')');

test('runHogQL: posts the query to the project with the key as a bearer token', async (t) => {
  const calls = mockFetch(t, () =>
    Response.json({ results: [[1, 'a']], columns: ['n', 's'] })
  );
  const rows = await runHogQL(ENV, 'SELECT 1');
  assert.deepEqual(rows, [[1, 'a']]);
  assert.equal(calls.length, 1);
  const { url, init } = calls[0];
  assert.equal(url, 'https://us.posthog.com/api/projects/4242/query/');
  assert.equal(init.method, 'POST');
  const headers = new Headers(init.headers);
  assert.equal(headers.get('authorization'), `Bearer ${ENV.key}`);
  assert.equal(headers.get('content-type'), 'application/json');
  assert.deepEqual(JSON.parse(String(init.body)), {
    query: { kind: 'HogQLQuery', query: 'SELECT 1', values: {} },
  });
  assert.equal(init.cache, 'no-store');
  assert.ok(init.signal instanceof AbortSignal);
});

test('runHogQL: values travel beside the query, never inside it', async (t) => {
  const calls = mockFetch(t, () => Response.json({ results: [] }));
  await runHogQL(ENV, 'SELECT {id}', { id: "a' OR 1=1 --", ids: ['x', 'y'] });
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), {
    query: {
      kind: 'HogQLQuery',
      query: 'SELECT {id}',
      values: { id: "a' OR 1=1 --", ids: ['x', 'y'] },
    },
  });
});

test('runHogQL: a non-2xx answer throws with the status only', async (t) => {
  mockFetch(
    t,
    () => new Response(`bad key ${ENV.key} secret-body-detail`, { status: 401 })
  );
  await assert.rejects(runHogQL(ENV, 'SELECT 1'), (err: unknown) => {
    assert.ok(err instanceof PostHogQueryError);
    assert.equal(err.status, 401);
    assert.match(err.message, /401/);
    assert.doesNotMatch(err.message, /phx_test_key_123|secret-body-detail/);
    return true;
  });
});

test('runHogQL: a 200 without a results table throws', async (t) => {
  mockFetch(t, () => Response.json({ error: 'nope' }));
  await assert.rejects(runHogQL(ENV, 'SELECT 1'), PostHogQueryError);
});

test('runHogQL: gives up after 10 seconds', async (t) => {
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  const asked: number[] = [];
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    asked.push(ms);
    return realTimeout(5);
  });
  mockFetch(t, ({ init }) => {
    const { promise, reject } = Promise.withResolvers<Response>();
    init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    return promise;
  });
  await assert.rejects(runHogQL(ENV, 'SELECT 1'), { name: 'TimeoutError' });
  assert.deepEqual(asked, [10_000]);
});

// --- SQL templates ---------------------------------------------------------------

/** V's visits left out, as the page asks by default. */
const OTHERS: Audience = { mine: false, pending: [] };
const WITH_MINE: Audience = { mine: true, pending: [] };

/** The audience filter as it ran against the live project on 2026-12-19. */
const KEEP =
  " AND distinct_id NOT IN (SELECT distinct_id FROM person_distinct_ids WHERE person.properties.visitor_kind = 'automated' OR person.properties.visitor_mine IN ('you', 'probably you')) AND distinct_id NOT IN {pending}";
const KEEP_MINE =
  " AND distinct_id NOT IN (SELECT distinct_id FROM person_distinct_ids WHERE person.properties.visitor_kind = 'automated') AND distinct_id NOT IN {pending}";

const RANGED = {
  totalsSql,
  trendSql,
  visitsSql,
  sourcesSql,
  pagesSql,
  readDepthSql,
  problemsSql,
  flowSql,
};

const BUILDERS = Object.fromEntries(
  Object.entries(RANGED).map(([name, build]) => [
    name,
    (range: AnalyticsRange) => build(range, OTHERS),
  ])
);

const STARTS: Record<AnalyticsRange, string> = {
  today: 'toStartOfDay(now())',
  '7d': 'now() - INTERVAL 7 DAY',
  '30d': 'now() - INTERVAL 30 DAY',
  '90d': 'now() - INTERVAL 90 DAY',
  '12m': 'now() - INTERVAL 365 DAY',
};

test('every range builder writes in its window’s start', () => {
  for (const [name, build] of Object.entries(BUILDERS)) {
    for (const [range, start] of Object.entries(STARTS)) {
      assert.ok(build(range as AnalyticsRange).includes(start), `${name}(${range})`);
    }
  }
});

test('every range builder refuses anything but the five ranges', () => {
  for (const [name, build] of Object.entries(BUILDERS)) {
    for (const bad of ['1y', '7', 7, "7d' OR 1=1 --", undefined, 'toString']) {
      assert.throws(
        () => build(bad as AnalyticsRange),
        {
          name: 'RangeError',
          message: 'analytics range must be today, 7d, 30d, 90d or 12m',
        },
        `${name}(${String(bad)})`
      );
    }
  }
});

// These are the texts that ran against the live project on 2026-12-18.
test('totals compare this period with the same length just before it', () => {
  assert.equal(
    oneLine(totalsSql('30d', OTHERS)),
    "SELECT uniqIf(distinct_id, timestamp >= now() - INTERVAL 30 DAY), countIf(timestamp >= now() - INTERVAL 30 DAY), uniqIf(distinct_id, (timestamp >= now() - INTERVAL 30 DAY - INTERVAL 30 DAY AND timestamp < now() - INTERVAL 30 DAY)), countIf((timestamp >= now() - INTERVAL 30 DAY - INTERVAL 30 DAY AND timestamp < now() - INTERVAL 30 DAY)) FROM events WHERE event = '$pageview' AND (timestamp >= now() - INTERVAL 30 DAY OR (timestamp >= now() - INTERVAL 30 DAY - INTERVAL 30 DAY AND timestamp < now() - INTERVAL 30 DAY))" +
      KEEP
  );
  // Today runs against yesterday up to this time of day, not all of yesterday.
  assert.ok(
    totalsSql('today', OTHERS).includes(
      '(timestamp >= toStartOfDay(now()) - INTERVAL 1 DAY AND timestamp < now() - INTERVAL 1 DAY)'
    )
  );
});

test('the trend buckets by hour today, by day, and by week over a year', () => {
  assert.equal(
    oneLine(trendSql('7d', OTHERS)),
    "SELECT if(timestamp >= now() - INTERVAL 7 DAY, 1, 0) AS is_cur, dateDiff('day', toDate(if(timestamp >= now() - INTERVAL 7 DAY, now() - INTERVAL 7 DAY, now() - INTERVAL 7 DAY - INTERVAL 7 DAY)), toDate(timestamp)) AS i, uniq(distinct_id), count(), toDate(now()), toHour(now()) FROM events WHERE event = '$pageview' AND (timestamp >= now() - INTERVAL 7 DAY OR (timestamp >= now() - INTERVAL 7 DAY - INTERVAL 7 DAY AND timestamp < now() - INTERVAL 7 DAY))" +
      KEEP +
      ' GROUP BY is_cur, i ORDER BY is_cur, i LIMIT 1000'
  );
  assert.ok(trendSql('today', OTHERS).includes('toHour(timestamp) AS i'));
  assert.ok(trendSql('12m', OTHERS).includes("dateDiff('week', "));
  assert.ok(visitsSql('today', OTHERS).includes('toHour($start_timestamp) AS i'));
  assert.ok(
    oneLine(visitsSql('90d', OTHERS)).includes(
      'FROM sessions WHERE ($start_timestamp >= now()'
    )
  );
});

test('visits and flow read as the plan’s SQL', () => {
  assert.equal(
    pinned(visitsSql('30d', OTHERS)),
    "SELECT if($start_timestamp >= now() - INTERVAL 30 DAY, 1, 0) AS is_cur, dateDiff('day', toDate(if($start_timestamp >= now() - INTERVAL 30 DAY, now() - INTERVAL 30 DAY, now() - INTERVAL 30 DAY - INTERVAL 30 DAY)), toDate($start_timestamp)) AS i, count(), sum($session_duration), toDate(now()), toHour(now()) FROM sessions WHERE ($start_timestamp >= now() - INTERVAL 30 DAY OR ($start_timestamp >= now() - INTERVAL 30 DAY - INTERVAL 30 DAY AND $start_timestamp < now() - INTERVAL 30 DAY))" +
      KEEP +
      ' GROUP BY is_cur, i ORDER BY is_cur, i LIMIT 1000'
  );
  // The filter belongs to the inner query, where each event still has its id.
  assert.equal(
    pinned(flowSql('30d', OTHERS)),
    "SELECT src, p[1] AS p1, p[2] AS p2, p[3] AS p3, count() AS visits FROM (SELECT properties.$session_id AS sid, arrayCompact(arrayMap(x -> x.2, arraySort(x -> x.1, groupArray((timestamp, properties.$pathname))))) AS p, argMin(coalesce(properties.$referring_domain, '$direct'), timestamp) AS src FROM events WHERE event = '$pageview' AND timestamp >= now() - INTERVAL 30 DAY AND properties.$session_id IS NOT NULL AND properties.$pathname IS NOT NULL" +
      KEEP +
      ' GROUP BY sid) GROUP BY src, p1, p2, p3 ORDER BY visits DESC LIMIT 2000'
  );
});

// The tap on a redacted line opens its form at once, but PostHog stamps the
// click a few ms after the page changed and calls it dead. A dead click whose
// last page change landed 0 to 100 ms before it is the page answering, so it
// is not counted; one without a page change, or with an older one, still is.
// Ran against the live project on 2026-12-19: 10 of 191 dead clicks in 90
// days had the answering shape, 7 had no page change at all.
test('problems leave out dead clicks the page answered within 100 ms', () => {
  assert.equal(
    pinned(problemsSql('30d', OTHERS)),
    "SELECT countIf(event = '$exception'), countIf(event = '$rageclick'), countIf(event = '$dead_click' AND NOT ifNull(dateDiff('millisecond', properties.$dead_click_last_mutation_timestamp, properties.$dead_click_event_timestamp) BETWEEN 0 AND 100, false)) FROM events WHERE event IN ('$exception', '$rageclick', '$dead_click') AND timestamp >= now() - INTERVAL 30 DAY" +
      KEEP
  );
});

// Each template ends its WHERE with the audience filter, before any GROUP BY.
test('every card query leaves out automated visitors, and V unless asked', () => {
  const ends: [string, (a: Audience) => string, string][] = [
    ['sources', (a) => sourcesSql('7d', a), `site != '${SITE_HOST}'`],
    ['pages', (a) => pagesSql('7d', a), 'properties.$pathname IS NOT NULL'],
    [
      'read depth',
      (a) => readDepthSql('7d', a),
      'properties.$prev_pageview_max_scroll_percentage IS NOT NULL',
    ],
    ['problems', (a) => problemsSql('7d', a), 'timestamp >= now() - INTERVAL 7 DAY'],
    ['live', liveSql, 'timestamp >= now() - INTERVAL 30 MINUTE'],
  ];
  for (const [name, build, last] of ends) {
    assert.ok(pinned(build(OTHERS)).includes(`${last}${KEEP}`), name);
    assert.ok(pinned(build(WITH_MINE)).includes(`${last}${KEEP_MINE}`), name);
  }
  for (const build of [
    ...Object.values(RANGED).map((b) => (a: Audience) => b('30d', a)),
    liveSql,
  ]) {
    const others = pinned(build(OTHERS));
    const all = pinned(build(WITH_MINE));
    assert.equal(others.split(KEEP).length, 2, others);
    assert.equal(all.split(KEEP_MINE).length, 2, all);
    assert.ok(!all.includes('visitor_mine'), all);
  }
});

test('pending ids never enter the SQL text', () => {
  const pending = ["evil') OR 1=1 --", 'pending-id-1'];
  for (const build of [
    ...Object.values(RANGED).map((b) => (a: Audience) => b('30d', a)),
    liveSql,
  ]) {
    const sql = build({ mine: false, pending });
    for (const id of pending) assert.ok(!sql.includes(id), sql);
  }
});

// PostHog answers at most 100 rows unless the query sets its own LIMIT.
test('queries that can pass 100 rows set their own LIMIT', () => {
  const limits: [string, string][] = [
    [trendSql('12m', OTHERS), 'LIMIT 1000'],
    [visitsSql('12m', OTHERS), 'LIMIT 1000'],
    [flowSql('30d', OTHERS), 'LIMIT 2000'],
    [sourcesSql('30d', OTHERS), 'LIMIT 200'],
    [readDepthSql('90d', OTHERS), 'LIMIT 1000'],
    [pagesSql('90d', OTHERS), 'LIMIT 8'],
    [liveSql(OTHERS), 'LIMIT 5000'],
  ];
  for (const [sql, limit] of limits) assert.ok(oneLine(sql).endsWith(limit), sql);
});

test('sources leave out visits from the site itself', () => {
  assert.ok(sourcesSql('7d', OTHERS).includes(`site != '${SITE_HOST}'`));
});

test('live asks for the last 30 minutes only', () => {
  assert.ok(liveSql(OTHERS).includes('timestamp >= now() - INTERVAL 30 MINUTE'));
});

test('every fetcher sends the pending ids as values', async (t) => {
  const pending = ['pending-aaa', 'pending-bbb'];
  const audience: Audience = { mine: true, pending };
  const calls = mockFetch(t, () => Response.json({ results: [] }));
  await Promise.all([
    fetchOverview(ENV, '7d', audience),
    fetchLive(ENV, audience),
    fetchSources(ENV, '7d', audience),
    fetchPages(ENV, '7d', audience),
    fetchFlow(ENV, '7d', audience),
    fetchProblems(ENV, '7d', audience),
  ]);
  assert.equal(calls.length, 9);
  for (const { init } of calls) {
    const { query } = JSON.parse(String(init.body));
    assert.deepEqual(query.values, { pending });
    assert.ok(query.query.includes(KEEP_MINE), query.query);
    for (const id of pending) assert.ok(!query.query.includes(id));
  }
});

// --- rows to plain values ----------------------------------------------------------

test('mapTotals reads the four numbers', () => {
  assert.deepEqual(mapTotals([[12, 40, 8, 30]]), {
    visitors: 12,
    views: 40,
    prevVisitors: 8,
    prevViews: 30,
  });
});

test('mapOverview: 7 days ends today, zero-fills, and splits the two periods', () => {
  const today = '2026-12-05';
  const overview = mapOverview(
    '7d',
    [[12, 40, 8, 30]],
    [
      [0, 0, 1, 2, today, 14],
      [1, 5, 3, 7, today, 14],
      [1, 7, 2, 4, today, 14],
      [1, 8, 99, 99, today, 14],
    ],
    [
      [0, 0, 4, 40, today, 14],
      [1, 5, 2, 100, today, 14],
      [1, 7, 1, 50, today, 14],
    ]
  );
  assert.equal(overview.unit, 'day');
  assert.deepEqual(overview.labels, [
    'Nov 28',
    'Nov 29',
    'Nov 30',
    'Dec 1',
    'Dec 2',
    'Dec 3',
    'Dec 4',
    'Dec 5',
  ]);
  assert.deepEqual(overview.metrics, [
    {
      key: 'visitors',
      total: 12,
      before: 8,
      now: [0, 0, 0, 0, 0, 3, 0, 2],
      prev: [1, 0, 0, 0, 0, 0, 0, 0],
    },
    {
      key: 'views',
      total: 40,
      before: 30,
      now: [0, 0, 0, 0, 0, 7, 0, 4],
      prev: [2, 0, 0, 0, 0, 0, 0, 0],
    },
    {
      key: 'visits',
      total: 3,
      before: 4,
      now: [0, 0, 0, 0, 0, 2, 0, 1],
      prev: [4, 0, 0, 0, 0, 0, 0, 0],
    },
    {
      key: 'seconds',
      total: 50,
      before: 10,
      now: [0, 0, 0, 0, 0, 50, 0, 50],
      prev: [10, 0, 0, 0, 0, 0, 0, 0],
    },
  ]);
});

test('mapOverview: today runs by hour up to this hour', () => {
  const overview = mapOverview(
    'today',
    [[1, 1, 0, 0]],
    [[1, 14, 1, 1, '2026-12-18', 14]],
    []
  );
  assert.equal(overview.unit, 'hour');
  assert.equal(overview.labels.length, 15);
  assert.equal(overview.labels[0], '12am');
  assert.equal(overview.labels[1], '1am');
  assert.equal(overview.labels[12], '12pm');
  assert.equal(overview.labels.at(-1), '2pm');
  assert.equal(overview.metrics[0].now[14], 1);
  // Without any visits the anchor still comes from the trend rows.
  assert.deepEqual(overview.metrics[3], {
    key: 'seconds',
    total: 0,
    before: 0,
    now: Array(15).fill(0),
    prev: Array(15).fill(0),
  });
});

test('mapOverview: a year runs by week, Monday to Monday', () => {
  const overview = mapOverview(
    '12m',
    [[0, 0, 0, 0]],
    [],
    [[1, 52, 4, 400, '2026-12-18', 20]]
  );
  assert.equal(overview.unit, 'week');
  assert.equal(overview.labels.length, 53);
  assert.equal(overview.labels[0], 'Dec 15');
  assert.equal(overview.labels.at(-1), 'Dec 14');
  assert.equal(overview.metrics[2].now[52], 4);
  assert.equal(overview.metrics[3].now[52], 100);
});

// On a Tuesday the 365 days before start on a Sunday and touch 54 Monday weeks,
// one more than the chart has; that bucket still counts in the totals.
test('mapOverview: a year’s totals count every row, even a bucket off the chart', () => {
  const today = '2026-12-22';
  const overview = mapOverview(
    '12m',
    [[0, 0, 0, 0]],
    [],
    [
      [1, 52, 3, 30, today, 10],
      [0, 0, 3, 60, today, 10],
      [0, 53, 4, 40, today, 10],
    ]
  );
  assert.equal(overview.labels.length, 53);
  const [, , visits, seconds] = overview.metrics;
  assert.deepEqual([visits.total, visits.before], [3, 7]);
  assert.deepEqual([seconds.total, seconds.before], [10, 14]);
  assert.equal(visits.prev.length, 53);
  assert.equal(visits.prev[0], 3);
  assert.equal(seconds.prev[0], 20);
});

test('mapOverview: no rows at all gives empty series', () => {
  const overview = mapOverview('30d', [[0, 0, 0, 0]], [], []);
  assert.deepEqual(overview.labels, []);
  for (const metric of overview.metrics) {
    assert.deepEqual([metric.now, metric.prev], [[], []], metric.key);
  }
});

test('fetchOverview asks for totals, trend and visits; one failure fails it', async (t) => {
  const answers = new Map<string, unknown[][]>([
    [totalsSql('90d', OTHERS), [[5, 9, 1, 2]]],
    [trendSql('90d', OTHERS), []],
  ]);
  const calls = mockFetch(t, ({ init }) => {
    const rows = answers.get(JSON.parse(String(init.body)).query.query);
    return rows ? Response.json({ results: rows }) : new Response('', { status: 500 });
  });
  await assert.rejects(fetchOverview(ENV, '90d', OTHERS), PostHogQueryError);
  assert.deepEqual(
    calls.map(({ init }) => JSON.parse(String(init.body)).query.query).sort(),
    [totalsSql('90d', OTHERS), trendSql('90d', OTHERS), visitsSql('90d', OTHERS)].sort()
  );
  answers.set(visitsSql('90d', OTHERS), []);
  const overview = await fetchOverview(ENV, '90d', OTHERS);
  assert.equal(overview.metrics[0].total, 5);
});

test('mapLive: people, a bar per minute, and the pages they are on; ids stay inside', () => {
  const live = mapLive([
    [0, 'id-a', '/blog/x'],
    [3, 'id-b', '/blog/x'],
    [45, 'id-a', '/'],
    [-2, 'id-b', null],
    [3, 'id-b', '/blog/x'],
  ]);
  assert.equal(live.people, 2);
  assert.equal(live.perMinute.length, 30);
  assert.equal(live.perMinute[29], 2);
  assert.equal(live.perMinute[26], 1);
  assert.equal(live.perMinute[0], 1);
  assert.equal(
    live.perMinute.reduce((a, b) => a + b, 0),
    4
  );
  assert.deepEqual(live.pages, [
    { path: '/blog/x', people: 2 },
    { path: '/', people: 1 },
  ]);
  assert.doesNotMatch(JSON.stringify(live), /id-/);
  assert.deepEqual(mapLive([]), {
    people: 0,
    perMinute: Array(30).fill(0),
    pages: [],
  });
});

test('mapLive: at most five pages, ties by path', () => {
  const rows = ['/f', '/e', '/d', '/c', '/b', '/a'].map((path, i) => [1, `p${i}`, path]);
  assert.deepEqual(
    mapLive(rows).pages.map((p) => p.path),
    ['/a', '/b', '/c', '/d', '/e']
  );
});

test('mapSources: plain channel names and the top sites', () => {
  assert.deepEqual(
    mapSources([
      ['Direct', '$direct', 233],
      ['Organic Search', 'www.google.com', 12],
      ['Organic Social', 't.co', 11],
      ['Organic Search', 'com.google.android.googlequicksearchbox', 7],
      ['Referral', 'github.com', 6],
      ['Paid Search', 'google.com', 2],
      ['Organic Video', 'www.youtube.com', 2],
      ['Email', 'mail.example', 1],
      ['AI', 'chatgpt.com', 1],
      [null, 'x.com', 1],
    ]),
    {
      channels: [
        { label: 'direct or apps', count: 233 },
        { label: 'search', count: 19 },
        { label: 'social', count: 11 },
        { label: 'other sites', count: 6 },
        { label: 'other', count: 3 },
        { label: 'video', count: 2 },
        { label: 'email', count: 1 },
        { label: 'ai assistants', count: 1 },
      ],
      sites: [
        { label: 'google.com', count: 14 },
        { label: 't.co', count: 11 },
        { label: 'google app', count: 7 },
        { label: 'github.com', count: 6 },
        { label: 'youtube.com', count: 2 },
      ],
    }
  );
});

test('mapPlaces: countries by code, top cities by name', () => {
  assert.deepEqual(
    mapPlaces([
      ['IN', 'India', 'New Delhi', 18],
      ['US', 'United States', null, 17],
      ['IN', 'India', 'Delhi', 10],
      ['GB', 'United Kingdom', 'London', 3],
      [null, null, null, 2],
      ['CA', 'Canada', 'London', 1],
      ['IN', 'India', 'Delhi', 1],
      ['JP', 'Japan', 'Tokyo', 1],
      ['FR', 'France', 'Paris', 1],
    ]),
    {
      countries: [
        { code: 'IN', name: 'India', visitors: 29 },
        { code: 'US', name: 'United States', visitors: 17 },
        { code: 'GB', name: 'United Kingdom', visitors: 3 },
        { code: '', name: 'unknown', visitors: 2 },
        { code: 'CA', name: 'Canada', visitors: 1 },
        { code: 'JP', name: 'Japan', visitors: 1 },
        { code: 'FR', name: 'France', visitors: 1 },
      ],
      cities: [
        { label: 'New Delhi', count: 18 },
        { label: 'Delhi', count: 11 },
        { label: 'London', count: 3 },
        { label: 'London', count: 1 },
        { label: 'Tokyo', count: 1 },
      ],
    }
  );
});

test('mapTech: unknown device types add up to one `other`', () => {
  assert.deepEqual(
    mapTech([
      ['Desktop', 'Chrome', 'Windows', 8],
      [null, null, null, 1],
      ['Console', 'Chrome', 'Windows', 1],
    ]).devices,
    [
      { label: 'computer', share: 80 },
      { label: 'other', share: 20 },
    ]
  );
});

test('mapTech: devices biggest first, so the solid part of the ring is the largest', () => {
  assert.deepEqual(
    mapTech([
      ['Mobile', 'Safari', 'iOS', 30],
      ['Desktop', 'Chrome', 'Windows', 25],
      ['Desktop', 'Chrome', 'Mac OS X', 20],
      ['Desktop', 'Firefox', 'Linux', 10],
    ]).devices,
    [
      { label: 'computer', share: 65 },
      { label: 'phone', share: 35 },
    ]
  );
});

test('mapTech: plain device names, top browsers and systems', () => {
  const tech = mapTech([
    ['Mobile', 'Chrome', 'Android', 6],
    ['Desktop', 'Chrome', 'Mac OS X', 3],
    ['Tablet', 'Safari', 'iOS', 1],
    ['Mobile', 'Firefox', 'Linux', 1],
    ['Mobile', 'Brave', 'Windows', 1],
    ['Mobile', null, null, 2],
  ]);
  assert.deepEqual(tech.devices, [
    { label: 'phone', share: 71 },
    { label: 'computer', share: 21 },
    { label: 'tablet', share: 7 },
  ]);
  assert.deepEqual(tech.browsers, [
    { label: 'Chrome', count: 9 },
    { label: 'unknown', count: 2 },
    { label: 'Safari', count: 1 },
    { label: 'Firefox', count: 1 },
  ]);
  assert.deepEqual(tech.systems, [
    { label: 'Android', count: 6 },
    { label: 'macOS', count: 3 },
    { label: 'unknown', count: 2 },
    { label: 'iOS', count: 1 },
  ]);
  assert.deepEqual(mapTech([]), { devices: [], browsers: [], systems: [] });
});

test('mapFlow: plain sources, null pages, rows without a first page dropped', () => {
  assert.deepEqual(
    mapFlow([
      ['$direct', '/', null, null, 157],
      [SITE_HOST, '/', '', null, 2],
      ['www.google.com', '/', '/a', '/b', 5],
      ['t.co', null, null, null, 1],
      ['t.co', '', null, null, 1],
    ]),
    [
      { source: 'direct', pages: ['/', null, null], visits: 159 },
      { source: 'google.com', pages: ['/', '/a', '/b'], visits: 5 },
    ]
  );
});

test('mapFlow: rows that read the same are one journey, most visits first', () => {
  assert.deepEqual(
    mapFlow([
      ['t.co', '/', null, null, 12],
      ['www.google.com', '/', null, null, 9],
      ['google.com', '/', null, null, 6],
      ['$direct', '/a', null, null, 4],
      [SITE_HOST, '/a', null, null, 1],
      ['google.com', '/', '/a', null, 1],
    ]),
    [
      { source: 'google.com', pages: ['/', null, null], visits: 15 },
      { source: 't.co', pages: ['/', null, null], visits: 12 },
      { source: 'direct', pages: ['/a', null, null], visits: 5 },
      { source: 'google.com', pages: ['/', '/a', null], visits: 1 },
    ]
  );
});

test('mapPages joins read depth by path, as a whole percentage', () => {
  assert.deepEqual(
    mapPages(
      [
        ['/blog/a', 10],
        ['/', 4],
      ],
      [
        ['/blog/a', 0.634],
        ['/elsewhere', 0.2],
      ]
    ),
    [
      { path: '/blog/a', visitors: 10, depth: 63 },
      { path: '/', visitors: 4, depth: null },
    ]
  );
});

test('mapProblems reads the three counts', () => {
  assert.deepEqual(mapProblems([[1, 2, 3]]), { errors: 1, rageClicks: 2, deadClicks: 3 });
});

// --- formatting ----------------------------------------------------------------------

test('changeOf compares a total with the period before', () => {
  assert.deepEqual(changeOf(15, 10), { direction: 'up', percent: 50 });
  assert.deepEqual(changeOf(5, 10), { direction: 'down', percent: 50 });
  assert.deepEqual(changeOf(10, 10), { direction: 'same', percent: 0 });
  assert.deepEqual(changeOf(1001, 1000), { direction: 'same', percent: 0 });
  assert.equal(changeOf(4, 0), null);
  assert.equal(changeOf(0, 0), null);
});

test('formatDuration reads seconds, minutes and hours', () => {
  assert.equal(formatDuration(0), '0s');
  assert.equal(formatDuration(48), '48s');
  assert.equal(formatDuration(108), '1m 48s');
  assert.equal(formatDuration(60), '1m');
  assert.equal(formatDuration(120), '2m');
  assert.equal(formatDuration(3900), '1h 05m');
});

test('formatCount groups thousands', () => {
  assert.equal(formatCount(1234567), '1,234,567');
  assert.equal(formatCount(12), '12');
});

// Four ticks of 1, 2, 2.5 or 5 × 10^k read as round numbers; 2.5 only from 25 up.
test('niceMax is four round steps, never under 4', () => {
  assert.equal(niceMax(0), 4);
  assert.equal(niceMax(3), 4);
  assert.equal(niceMax(5), 8);
  assert.equal(niceMax(9), 20);
  assert.equal(niceMax(10), 20);
  assert.equal(niceMax(11), 20);
  assert.equal(niceMax(37), 40);
  assert.equal(niceMax(81), 100);
  assert.equal(niceMax(150), 200);
  assert.equal(niceMax(400), 400);
  assert.equal(niceMax(401), 800);
  assert.equal(niceMax(801), 1000);
  assert.equal(niceMax(Number.NaN), 4);
});
