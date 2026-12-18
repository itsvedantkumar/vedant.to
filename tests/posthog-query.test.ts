// The PostHog query client and the analytics page's queries: the request it
// sends, what it does with a failure, the fixed SQL templates (the day count is
// the only variable) and the mappers that turn rows into plain words.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { SITE_HOST } from '@/lib/constants';
import {
  PostHogQueryError,
  RANGE_DAYS,
  countriesSql,
  describeChange,
  devicesSql,
  mapCountries,
  mapDevices,
  mapPages,
  mapPerDay,
  mapProblems,
  mapSources,
  mapTotals,
  pagesSql,
  perDaySql,
  problemsSql,
  readDepthSql,
  runHogQL,
  sourcesSql,
  totalsSql,
  type Days,
} from '@/lib/posthog/query';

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
    query: { kind: 'HogQLQuery', query: 'SELECT 1' },
  });
  assert.equal(init.cache, 'no-store');
  assert.ok(init.signal instanceof AbortSignal);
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

const BUILDERS = {
  totalsSql,
  perDaySql,
  pagesSql,
  readDepthSql,
  sourcesSql,
  countriesSql,
  devicesSql,
  problemsSql,
};

test('query builders embed the day count as a number', () => {
  for (const [name, build] of Object.entries(BUILDERS)) {
    for (const days of [7, 30, 90] as const) {
      assert.ok(build(days).includes(`INTERVAL ${days} DAY`), name);
    }
  }
  assert.match(totalsSql(30), /INTERVAL 60 DAY/);
});

test('query builders refuse anything but 7, 30 or 90', () => {
  for (const [name, build] of Object.entries(BUILDERS)) {
    for (const bad of [0, 5, 7.5, 365, '7', '7 DAY) OR 1=1 --', NaN]) {
      assert.throws(() => build(bad as Days), RangeError, `${name}(${String(bad)})`);
    }
  }
});

// PostHog answers at most 100 rows unless the query sets its own LIMIT; past
// 100 tracked paths, top pages would silently lose their read depth.
test('read depth asks for more than the 100-row default', () => {
  assert.match(readDepthSql(90), /ORDER BY count\(\) DESC\s+LIMIT 1000$/);
});

test('RANGE_DAYS maps every range to its day count', () => {
  assert.deepEqual(RANGE_DAYS, { '7d': 7, '30d': 30, '90d': 90 });
});

test('sources leave out visits from the site itself', () => {
  assert.ok(sourcesSql(7).includes(`'${SITE_HOST}'`));
});

test('mapTotals reads the four numbers', () => {
  assert.deepEqual(mapTotals([[12, 40, 8, 30]]), {
    visitors: 12,
    views: 40,
    prevVisitors: 8,
    prevViews: 30,
  });
  assert.deepEqual(mapTotals([]), {
    visitors: 0,
    views: 0,
    prevVisitors: 0,
    prevViews: 0,
  });
});

test('mapPerDay covers the whole period up to today, quiet ends included', () => {
  // One visit three days before today, in a 7-day window: 8 dates, ending today.
  const days = mapPerDay([['2026-12-15', 4, '2026-12-18']], 7);
  assert.deepEqual(
    days.map((d) => d.day),
    [
      '2026-12-11',
      '2026-12-12',
      '2026-12-13',
      '2026-12-14',
      '2026-12-15',
      '2026-12-16',
      '2026-12-17',
      '2026-12-18',
    ]
  );
  assert.deepEqual(
    days.map((d) => d.visitors),
    [0, 0, 0, 0, 4, 0, 0, 0]
  );
  assert.deepEqual(mapPerDay([], 7), []);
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
  assert.deepEqual(mapPages([['/x', 1]], null), [
    { path: '/x', visitors: 1, depth: null },
  ]);
});

test('mapSources: no referrer reads "direct or apps"', () => {
  assert.deepEqual(
    mapSources([
      ['$direct', 9],
      ['news.ycombinator.com', 4],
    ]),
    [
      { label: 'direct or apps', visitors: 9 },
      { label: 'news.ycombinator.com', visitors: 4 },
    ]
  );
});

test('mapCountries: a missing country reads "unknown"', () => {
  assert.deepEqual(
    mapCountries([
      ['India', 5],
      [null, 2],
    ]),
    [
      { label: 'India', visitors: 5 },
      { label: 'unknown', visitors: 2 },
    ]
  );
});

test('mapDevices: unknown device types add up to one `other`', () => {
  assert.deepEqual(
    mapDevices([
      ['Desktop', 8],
      [null, 1],
      ['Console', 1],
    ]),
    [
      { label: 'computer', share: 80 },
      { label: 'other', share: 20 },
    ]
  );
});

test('mapDevices: plain names and each one’s share', () => {
  assert.deepEqual(
    mapDevices([
      ['Mobile', 6],
      ['Desktop', 3],
      ['Tablet', 1],
    ]),
    [
      { label: 'phone', share: 60 },
      { label: 'computer', share: 30 },
      { label: 'tablet', share: 10 },
    ]
  );
  assert.deepEqual(mapDevices([]), []);
});

test('mapProblems reads the three counts', () => {
  assert.deepEqual(mapProblems([[1, 2, 3]]), { errors: 1, rageClicks: 2, deadClicks: 3 });
});

test('describeChange says how this period compares with the one before', () => {
  assert.equal(describeChange(15, 10, 7), 'that’s 50% more than the 7 days before.');
  assert.equal(describeChange(5, 10, 30), 'that’s 50% fewer than the 30 days before.');
  assert.equal(describeChange(10, 10, 7), 'that’s the same as the 7 days before.');
  assert.equal(
    describeChange(1001, 1000, 7),
    'that’s about the same as the 7 days before.'
  );
  assert.equal(describeChange(4, 0, 90), 'nobody visited in the 90 days before.');
  assert.equal(describeChange(0, 0, 7), 'nobody visited in the 7 days before either.');
});
