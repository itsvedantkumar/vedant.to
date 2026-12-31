// Text a visitor's browser wrote is cut where it is read (TEXT_MAX), and what
// runs over it takes time in line with its length: a long value costs the
// analytics pages nothing and shows no more than its first part. Real values
// are far shorter and read as before.
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { FlowChart } from '@/components/dashboard/analytics/charts';
import { clearHogQLCache, mapFlow, mapLive, type FlowRow } from '@/lib/posthog/query';
import { visitorDetail } from '@/lib/visitors/detail';
import { gpuWords, placeOf, uaParts } from '@/lib/visitors/labels';
import { PERSON_SQL, activitySql } from '@/lib/visitors/query';
import { visitorOf } from '@/lib/visitors/read';

const MAX = 500;
const LONG = 60_000;

/** CPU time, not the wall clock: the full suite runs test files side by side. */
function cpuMs(run: () => void): number {
  const started = process.cpuUsage();
  run();
  const { user, system } = process.cpuUsage(started);
  return (user + system) / 1000;
}

const NONE = [[], []];
/** One `activitySql` row in its column order. */
function activityRow(over: Record<number, unknown> = {}): unknown[] {
  const at = '2026-12-18T10:00:00.000000+05:30';
  const row: unknown[] = [
    ...['v', at, at, 1, 1, 1, 1, 0, 1, 1, [], [], ['2026-12-18'], [], at],
    ...[NONE, NONE, NONE, [], NONE, NONE, '2026-12-19', 2, at],
  ];
  for (const [i, v] of Object.entries(over)) row[Number(i)] = v;
  return row;
}

beforeEach(() => clearHogQLCache());

test('uaParts: time in line with the user agent’s length', () => {
  const ms = cpuMs(() => {
    uaParts(`Version/${'1'.repeat(LONG)}`);
    uaParts('Version/1 '.repeat(LONG / 10));
  });
  assert.ok(ms < 500, `took ${Math.round(ms)} ms`);
});

test('uaParts: Safari only where its name follows a version', () => {
  assert.equal(uaParts('X (Macintosh) Version/18.1 Safari/605.1.15').browser, 'Safari');
  assert.equal(uaParts('X (Macintosh) Safari/605.1.15 Version/18.1').browser, null);
  assert.equal(uaParts('X (Macintosh) Version/x Safari/605.1.15').browser, null);
});

test('placeOf: time in line with the length of the network’s city', () => {
  const placed = (city: string) =>
    placeOf({
      ...{ city: null, region: null, regionCode: null, country: null },
      ...{ countryCode: null, lat: null, lon: null },
      edge: {
        city: null,
        region: null,
        country: null,
        postal: null,
        lat: null,
        lon: null,
      },
      network: {
        ...{ name: 'example', kind: 'line', asn: null, org: null },
        place: {
          ...{ city, region: null, regionCode: null, country: null },
          ...{ countryCode: null, lat: null, lon: null },
        },
      },
    }).roughCity;
  const ms = cpuMs(() => {
    placed('('.repeat(LONG));
    placed(`a${' '.repeat(LONG)}b`);
  });
  assert.ok(ms < 500, `took ${Math.round(ms)} ms`);
  assert.equal(placed('Example City (Industrial (North) Layout) '), 'Example City');
  assert.equal(placed('Example (City) North'), 'Example (City) North');
  assert.equal(placed('(Layout)'), null);
});

test('gpuWords: time in line with the length of the renderer string', () => {
  const ms = cpuMs(() => {
    gpuWords(' '.repeat(LONG) + 'x');
    gpuWords('(0x1)'.repeat(LONG / 5) + '\n');
  });
  assert.ok(ms < 500, `took ${Math.round(ms)} ms`);
});

test('gpuWords: the chip of each renderer string browsers send', () => {
  const words: [string, string][] = [
    ['ANGLE (Qualcomm, Adreno (TM) 740, OpenGL ES 3.2)', 'adreno 740'],
    ['ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)', 'apple m2'],
    [
      'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 (0x00002504) Direct3D11 vs_5_0 ps_5_0, D3D11)',
      'nvidia geforce rtx 3060',
    ],
    [
      'ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)',
      'intel uhd graphics 620 direct3d11 vs_5_0 ps_5_0',
    ],
    ['Mali-G78', 'mali-g78'],
    ['Apple GPU', 'apple gpu'],
  ];
  for (const [raw, chip] of words) assert.equal(gpuWords(raw), chip, raw);
});

test('visitorOf: every text a browser wrote is cut, in the person and in the activity', () => {
  const long = 'x'.repeat(LONG);
  const path = `/${long}`;
  const props = Object.fromEntries(
    [
      ...['$raw_user_agent', 'net_name', 'net_city', 'net_org', 'device_gpu', 'fp_id'],
      ...[
        'device_model',
        'languages',
        '$browser',
        '$os',
        '$geoip_city_name',
        'intl_zone',
      ],
      ...['visitor_reads', 'edge_city', 'webrtc_ips', 'accept_language', 'real_ip'],
    ].map((key) => [key, long])
  );
  const v = visitorOf(
    { ...props, net_kind: 'line' },
    activityRow({
      10: [path],
      13: [long],
      15: [[path], [3]],
      18: [path],
      19: [[path], [1]],
      20: [[path], [1]],
    }),
    ['v', 'Direct', long, 1, NONE, NONE, [[long], [1]]]
  );
  const longest = (value: unknown): number => {
    if (typeof value === 'string') return value.length;
    if (value instanceof Map) return longest([...value]);
    if (value === null || typeof value !== 'object') return 0;
    return Object.values(value).reduce<number>((n, x) => Math.max(n, longest(x)), 0);
  };
  assert.equal(longest(v), MAX);
});

test('mapFlow and mapLive cut paths and sources', () => {
  const long = 'x'.repeat(LONG);
  const [row] = mapFlow([[long, `/${long}`, `/${long}`, null, 1]]);
  assert.equal(row.source.length, MAX);
  assert.deepEqual(
    row.pages.map((p) => p?.length),
    [MAX, MAX, undefined]
  );
  assert.equal(mapLive([[0, 'v', `/${long}`]]).pages[0].path.length, MAX);
});

test('the flow card stays small whatever paths it is given', () => {
  const rows: FlowRow[] = mapFlow(
    Array.from({ length: 5 }, (_, i) => {
      const path = `/${i}${'x'.repeat(LONG)}`;
      return [`${i}.example`, path, path, path, 5 - i];
    })
  );
  const html = renderToStaticMarkup(
    createElement(FlowChart, { rows, titles: new Map() })
  );
  assert.ok(html.length < 100_000, `${html.length} characters`);
});

test('visitorDetail: a property’s name is cut like its value', async (t) => {
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const { query } = JSON.parse(String(init.body)).query;
    const results =
      query === PERSON_SQL
        ? [[JSON.stringify({ ['k'.repeat(LONG)]: 'v'.repeat(LONG) })]]
        : query === activitySql('30d', 'one')
          ? [activityRow()]
          : [];
    return Response.json({ results });
  });
  const detail = await visitorDetail({ key: 'phx_t', projectId: '1' }, 'v', '30d');
  assert.ok(detail);
  const [{ key, value }] = detail.properties.other;
  assert.deepEqual([key.length, value.length], [MAX, MAX]);
});
