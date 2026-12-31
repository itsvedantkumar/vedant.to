// The HogQL texts the visitor read and the one-visitor page run. Fixed
// templates: the range's window is the only interpolated text, and a visitor id
// travels only as the `{id}` value. Every query that counts activity filters by
// event name, and every one that reads an address also leaves out
// `$lib = 'site-server'` (the server's own label saves carry the server's
// address) and events from a local test build (`$host` localhost). Column order
// is the contract with lib/visitors/read.ts and lib/visitors/detail.ts.
import { SITE_HOST_SQL, cutSql, fragments, windowOf } from '@/lib/posthog/query';
import type { AnalyticsRange } from '@/lib/validation';

/** Never the server's own label saves, never a local test build. */
const REAL =
  "properties.$lib != 'site-server' AND NOT (properties.$host LIKE 'localhost%' OR properties.$host LIKE '127.0.0.1%')";

// What counts as a visit: the script's page views, leaves and clicks, and the
// server's page views (a reader whose blocker stops the script has only
// those). `vid_restored` and `visitor_network` are left out: the script sends
// each beside a page view of the same load, so they add no visit, and a
// blocker that lets an unload beacon through would make them look like one.
const ACTIVITY = `event IN ('$pageview', '$pageleave', '$autocapture', 'server_pageview') AND ${REAL}`;

/**
 * The person properties `peopleSql` reads, in its column order after the id:
 * the visit-time labels and network (lib/visitors/stamp.ts), PostHog's own
 * device and GeoIP facts, the edge's place, the browser's facts, and the four
 * groups the dashboard saves one way (lib/visitors/groups.ts).
 */
export const PEOPLE_KEYS = [
  'visitor_kind',
  'your_wifi',
  'scripted',
  'net_ip',
  'net_name',
  'net_kind',
  'net_asn',
  'net_org',
  'net_city',
  'net_region',
  'net_country',
  'net_cc',
  'net_rc',
  'net_lat',
  'net_lon',
  'via_name',
  'via_kind',
  'real_ip',
  '$raw_user_agent',
  'accept_language',
  '$os',
  '$os_version',
  '$browser',
  '$browser_version',
  '$device_type',
  '$screen_width',
  '$screen_height',
  '$geoip_city_name',
  '$geoip_subdivision_1_name',
  '$geoip_subdivision_1_code',
  '$geoip_country_code',
  '$geoip_country_name',
  '$geoip_accuracy_radius',
  '$geoip_postal_code',
  '$geoip_latitude',
  '$geoip_longitude',
  'edge_city',
  'edge_region',
  'edge_country',
  'edge_postal',
  'edge_lat',
  'edge_lon',
  'intl_zone',
  'languages',
  'device_model',
  'device_platform_version',
  'device_arch',
  'device_gpu',
  'device_memory_gb',
  'device_cores',
  'connection',
  'device_touch_points',
  'device_pixel_ratio',
  'fp_id',
  'fp_confidence',
  'webrtc_ips',
  'visitor_loyalty',
  'visitor_reads',
  'visitor_depth',
  'visitor_source',
] as const;

export type PeopleKey = (typeof PEOPLE_KEYS)[number];

/** The most visitors one read holds, the newest: `readVisitors` logs when it is reached. */
export const VISITORS_MAX = 5000;

/** The newest ids with activity in the range or the period before it. */
const newest = (range: AnalyticsRange): string =>
  `GROUP BY distinct_id HAVING max(timestamp) >= ${windowOf(range).start} - ${windowOf(range).length} ORDER BY max(timestamp) DESC LIMIT ${VISITORS_MAX}`;

/**
 * Holds a query to the ids `activitySql` answers, so that ids the read does not
 * show never take the place of ones it does.
 */
const active = (range: AnalyticsRange): string =>
  `distinct_id IN (SELECT distinct_id FROM events WHERE ${ACTIVITY} ${newest(range)})`;

/** The labels and facts, as text, of each visitor `activitySql` answers: `[id, …PEOPLE_KEYS]`. */
export function peopleSql(range: AnalyticsRange): string {
  const columns = PEOPLE_KEYS.map((key) =>
    cutSql(`toString(person.properties.${key})`)
  ).join(', ');
  return `SELECT distinct_id, ${columns} FROM person_distinct_ids WHERE ${active(range)} LIMIT ${VISITORS_MAX}`;
}

/** The most pages or sources one visitor's map holds: more than the site has pages. */
const KEYS_MAX = 1000;

/** A `sumMapIf` or `maxMapIf` cut to its first `KEYS_MAX` keys, still `[keys, values]`. */
const capped = (map: string): string =>
  `tuple(${[1, 2].map((part) => `arraySlice(tupleElement(${map}, ${part}), 1, ${KEYS_MAX})`).join(', ')})`;

/**
 * One row per visitor with activity in the range or the period before it,
 * newest first (`'one'`: the visitor `{id}`, whenever last seen), every column
 * over all their events: `[id, first, last, current, days, sessions,
 * pageviews, clicks, serverViews, browserEvents, paths, serverPaths, dayList,
 * ips, firstServerView, readSeconds, readDepth, views, pages, scrollSum,
 * scrollCount, today, hourNow, now]`.
 * - `paths` and `serverPaths`: up to 40 pages viewed by the script and by the
 *   server; `dayList` up to 400 days (`YYYY-MM-DD`); `ips` up to 20 addresses.
 * - `firstServerView`: the earliest server page view (meaningless when
 *   `serverViews` is 0).
 * - `readSeconds` and `readDepth`: per page left, seconds summed and furthest
 *   content scroll (0 to 1; a page never measured reads -1).
 * - `views`: page views per chart bucket, the key `is_cur × 100000 + bucket`
 *   as `mapOverview` (lib/posthog/query.ts) counts buckets; `pages`: up to 200
 *   pages viewed in the range; `scrollSum` and `scrollCount`: per page left in
 *   the range, the furthest scroll summed and the number of measures.
 * - `today`, `hourNow` and `now`: PostHog's clock, in the project's zone.
 * Paths and addresses are cut (`cutSql`), and a visitor's maps hold at most
 * `KEYS_MAX` pages.
 */
export function activitySql(range: AnalyticsRange, one?: 'one'): string {
  const { start, cur, both, bucket } = fragments(range, 'timestamp');
  const path = cutSql('properties.$pathname');
  const prevPath = `[${cutSql('toString(properties.$prev_pageview_pathname)')}]`;
  const read =
    "event IN ('$pageview', '$pageleave') AND properties.$prev_pageview_pathname IS NOT NULL";
  const scroll = `${read} AND ${cur} AND properties.$prev_pageview_max_scroll_percentage IS NOT NULL`;
  const columns = [
    'distinct_id',
    'min(timestamp)',
    'max(timestamp)',
    `max(timestamp) >= ${start}`,
    'uniq(toDate(timestamp))',
    "uniqIf($session_id, $session_id != '')",
    "countIf(event = '$pageview')",
    "countIf(event = '$autocapture')",
    "countIf(event = 'server_pageview')",
    "countIf(event != 'server_pageview')",
    `groupUniqArrayIf(40)(${path}, event = '$pageview')`,
    `groupUniqArrayIf(40)(${path}, event = 'server_pageview')`,
    'groupUniqArray(400)(toString(toDate(timestamp)))',
    `groupUniqArray(20)(${cutSql('properties.$ip')})`,
    "minIf(timestamp, event = 'server_pageview')",
    capped(
      `sumMapIf(${prevPath}, [ifNull(toFloat(properties.$prev_pageview_duration), 0)], ${read})`
    ),
    capped(
      `maxMapIf(${prevPath}, [ifNull(toFloat(properties.$prev_pageview_max_content_percentage), -1)], ${read})`
    ),
    `sumMapIf([toInt(if(${cur}, 1, 0)) * 100000 + ${bucket}], [1], event = '$pageview' AND ${both})`,
    `groupUniqArrayIf(200)(${path}, event = '$pageview' AND ${cur} AND properties.$pathname IS NOT NULL)`,
    capped(
      `sumMapIf(${prevPath}, [toFloat(properties.$prev_pageview_max_scroll_percentage)], ${scroll})`
    ),
    capped(`sumMapIf(${prevPath}, [1], ${scroll})`),
    'toDate(now())',
    'toHour(now())',
    'now()',
  ].join(', ');
  const tail = one ? 'AND distinct_id = {id} GROUP BY distinct_id' : newest(range);
  return `SELECT ${columns} FROM events WHERE ${ACTIVITY} ${tail}`;
}

/**
 * How each visitor `activitySql` answers first arrived, all their visits'
 * length, and their visits in the range and the period before it: `[id, channel, domain, seconds, visits,
 * visitSeconds, sources]`. `visits` and `visitSeconds` are keyed per chart
 * bucket as `views` in `activitySql`; `sources` counts the range's visits per
 * `channel + '\n' + site` (`$direct` without one), never the site itself.
 */
export function arrivalsSql(range: AnalyticsRange): string {
  const { cur, both, bucket } = fragments(range, '$start_timestamp');
  const key = `[toInt(if(${cur}, 1, 0)) * 100000 + ${bucket}]`;
  const site = "coalesce($entry_referring_domain, '$direct')";
  const source = `concat(ifNull($channel_type, ''), '\\n', ${cutSql(site)})`;
  const sources = capped(
    `sumMapIf([${source}], [1], ${cur} AND ${site} != ${SITE_HOST_SQL})`
  );
  return `SELECT distinct_id, argMin($channel_type, $start_timestamp), argMin(${cutSql('$entry_referring_domain')}, $start_timestamp), sum($session_duration), sumMapIf(${key}, [1], ${both}), sumMapIf(${key}, [ifNull(toFloat($session_duration), 0)], ${both}), ${sources} FROM sessions WHERE ${active(range)} GROUP BY distinct_id LIMIT ${VISITORS_MAX}`;
}

/**
 * One visitor's events, newest first: `[timestamp, event, sessionId, path,
 * prevPath, prevSeconds, prevDepth, externalUrl, copiedText, webrtcIps]`.
 * The server's page views have no session; `visitor_network` carries the
 * addresses WebRTC saw on that load.
 */
export const TIMELINE_SQL = `SELECT timestamp, event, $session_id, ${cutSql('properties.$pathname')}, ${cutSql('properties.$prev_pageview_pathname')}, toFloat(properties.$prev_pageview_duration), toFloat(properties.$prev_pageview_max_content_percentage), ${cutSql('properties.$external_click_url')}, ${cutSql('properties.$selected_content')}, ${cutSql('properties.webrtc_ips')} FROM events WHERE distinct_id = {id} AND event IN ('$pageview', '$pageleave', '$autocapture', '$copy_autocapture', 'server_pageview', 'visitor_network') AND ${REAL} ORDER BY timestamp DESC LIMIT 2000`;

/** One visitor's visits, newest first: `[sessionId, start, seconds, channel, domain]`. */
export const SESSIONS_SQL = `SELECT session_id, $start_timestamp, $session_duration, $channel_type, ${cutSql('$entry_referring_domain')} FROM sessions WHERE distinct_id = {id} ORDER BY $start_timestamp DESC LIMIT 200`;

/** One visitor's visits that have a recording: `[sessionId]`. */
export const RECORDINGS_SQL =
  'SELECT session_id FROM session_replay_events WHERE distinct_id = {id} GROUP BY session_id LIMIT 200';

/** One visitor's every person property, as PostHog's JSON text: `[properties]`. */
export const PERSON_SQL =
  'SELECT person.properties FROM person_distinct_ids WHERE distinct_id = {id} LIMIT 1';

/** One visitor's every address, newest last use first: `[ip, first, last, events]`. */
export const ADDRESSES_SQL = `SELECT ${cutSql('properties.$ip')}, min(timestamp), max(timestamp), count() FROM events WHERE distinct_id = {id} AND event IN ('$pageview', '$pageleave', '$autocapture', 'server_pageview', 'vid_restored', 'visitor_network') AND ${REAL} AND properties.$ip IS NOT NULL GROUP BY 1 ORDER BY 3 DESC LIMIT 200`;

/** The TLS fingerprints (JA4) of one visitor's page loads: `[ja4, first, last, count]`. */
export const JA4_SQL = `SELECT ${cutSql('properties.tls_ja4')}, min(timestamp), max(timestamp), count() FROM events WHERE distinct_id = {id} AND event = 'server_pageview' AND ${REAL} AND properties.tls_ja4 IS NOT NULL GROUP BY 1 ORDER BY 3 DESC LIMIT 50`;
