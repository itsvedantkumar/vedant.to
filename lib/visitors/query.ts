// The HogQL texts the visitor census and the one-visitor page run. Fixed
// templates: the range's window is the only interpolated text, and a visitor id
// travels only as the `{id}` value. Every query filters by event name, and
// every one that reads an address also leaves out `$lib = 'site-server'` (the
// server's own label saves carry the server's address) and events from a local
// test build (`$host` localhost). Column order is the contract with
// lib/visitors/census.ts and lib/visitors/detail.ts.
import { windowOf } from '@/lib/posthog/query';
import type { AnalyticsRange } from '@/lib/validation';

/** Never the server's own label saves, never a local test build. */
const REAL =
  "properties.$lib != 'site-server' AND NOT (properties.$host LIKE 'localhost%' OR properties.$host LIKE '127.0.0.1%')";

/**
 * Every address and day of a page view, by the script or the server, of a
 * browser marked as the owner's, over the last 400 days: an address shared
 * with him longer ago says nothing about who a visitor is now.
 */
export const OWNER_DAYS = `SELECT properties.$ip, toDate(timestamp) FROM events WHERE event IN ('$pageview', 'server_pageview') AND timestamp >= now() - INTERVAL 400 DAY AND ${REAL} AND distinct_id IN (SELECT distinct_id FROM person_distinct_ids WHERE toString(person.properties.$internal_or_test_user) = 'true')`;

// What counts as a visit: the script's page views, leaves and clicks, and the
// server's page views (a reader whose blocker stops the script has only
// those). `vid_restored` and `visitor_network` are left out: the script sends
// each beside a page view of the same load, so they add no visit, and a
// blocker that lets an unload beacon through would make them look like one.
const ACTIVITY = `event IN ('$pageview', '$pageleave', '$autocapture', 'server_pageview') AND ${REAL}`;

// A server page view has no session: an empty one is not a visit. The
// `scriptElse` column reads what else the script sends: its facts (`$set`,
// `visitor_network`), a restore, vitals, errors. A background tab sends its
// facts at once and holds its page view until the tab is seen, so these alone
// prove the script ran. Read only `within` the census window: all-time, it
// scans every script event the project ever stored.
const seenColumns = (within: string) =>
  "uniqIf($session_id, $session_id != ''), uniq(toDate(timestamp)), " +
  "countIf(event = '$pageview'), countIf(event = '$autocapture'), " +
  'argMax(properties.$ip, timestamp), argMax(properties.$geoip_city_name, timestamp), ' +
  'argMax(properties.$geoip_subdivision_1_name, timestamp), ' +
  'argMax(properties.$geoip_country_code, timestamp), ' +
  'argMax(properties.$geoip_country_name, timestamp), ' +
  'argMax(properties.$geoip_time_zone, timestamp), argMax(properties.$timezone, timestamp), ' +
  'argMax(properties.$device_type, timestamp), argMax(properties.$device, timestamp), ' +
  'argMax(properties.$os, timestamp), argMax(properties.$os_version, timestamp), ' +
  'argMax(properties.$browser, timestamp), ' +
  'argMax(toInt(properties.$browser_version), timestamp), ' +
  'argMax(properties.$browser_language, timestamp), ' +
  'argMax(properties.$screen_width, timestamp), argMax(properties.$screen_height, timestamp), ' +
  'argMax(properties.$webview_app, timestamp), ' +
  'argMax(properties.$virt_traffic_type, timestamp), ' +
  'argMax(properties.$virt_bot_name, timestamp), ' +
  "groupUniqArrayIf(40)(properties.$pathname, event = '$pageview'), " +
  `groupUniqArrayIf(5)(properties.$ip, (properties.$ip, toDate(timestamp)) IN (${OWNER_DAYS})), ` +
  'argMax(toFloat(properties.$geoip_accuracy_radius), timestamp), ' +
  "countIf(event = 'server_pageview'), countIf(event != 'server_pageview'), " +
  'argMax(properties.edge_city, timestamp), argMax(properties.edge_region, timestamp), ' +
  'argMax(properties.edge_postal, timestamp), argMax(toFloat(properties.edge_lat), timestamp), ' +
  'argMax(toFloat(properties.edge_lon), timestamp), ' +
  'argMax(toFloat(properties.$geoip_latitude), timestamp), ' +
  'argMax(toFloat(properties.$geoip_longitude), timestamp), ' +
  "groupUniqArrayIf(40)(properties.$pathname, event = 'server_pageview'), " +
  'argMax(properties.$raw_user_agent, timestamp), ' +
  "argMaxIf(toString(properties.sec_fetch_user), timestamp, event = 'server_pageview'), " +
  'groupUniqArray(400)(toString(toDate(timestamp))), ' +
  'argMax(properties.$geoip_postal_code, timestamp), ' +
  'argMax(properties.edge_country, timestamp), ' +
  "toInt(distinct_id IN (SELECT distinct_id FROM events WHERE properties.$lib = 'web' AND event IN ('$set', 'visitor_network', 'vid_restored', '$web_vitals', '$exception') AND " +
  `${within} AND ${REAL})), ` +
  "minIf(timestamp, event = 'server_pageview'), now()";

/**
 * One row per visitor seen in the range or the period before it, newest first:
 * `[id, first, last, current, sessions, days, views, clicks, ip, city, region,
 * countryCode, country, geoZone, zone, deviceType, device, os, osVersion,
 * browser, browserVersion, language, screenWidth, screenHeight, webviewApp,
 * traffic, botName, paths, shared, radiusKm, serverViews, browserEvents,
 * edgeCity, edgeRegion, edgePostal, edgeLat, edgeLon, lat, lon, serverPaths,
 * userAgent, secFetchUser, dayList, postal, edgeCountry, scriptElse,
 * firstServerView, now]`.
 * `views` and `paths` are the script's page views, `serverViews` and
 * `serverPaths` the server's; `browserEvents` the script's page views, leaves
 * and clicks, and `scriptElse` 1 when it sent anything else in the range or the
 * period before it (its facts from a background tab never seen);
 * `firstServerView` is the earliest server page view (meaningless when
 * `serverViews` is 0); `shared` holds up to five addresses the
 * visitor used on a day the owner's browsers used them; `radiusKm` is GeoIP's
 * own accuracy radius for the latest place; `edge*` is where Vercel put the
 * latest server page view;
 * `userAgent` and `secFetchUser` (`'true'` when the browser said a person
 * asked for the page) come from the server's page views only; `dayList` is
 * up to 400 of the days seen. A latest value skips events that lack it.
 * `'one'` is the same row for the visitor `{id}`, all-time.
 */
export function seenSql(range: AnalyticsRange | 'one'): string {
  if (range === 'one') {
    return `SELECT distinct_id, min(timestamp), max(timestamp), 1 AS current, ${seenColumns('distinct_id = {id}')} FROM events WHERE ${ACTIVITY} AND distinct_id = {id} GROUP BY distinct_id LIMIT 1`;
  }
  const { start, length } = windowOf(range);
  const since = `timestamp >= ${start} - ${length}`;
  // Only visitors active in the window are aggregated, over all their events.
  return `SELECT distinct_id, min(timestamp), max(timestamp), max(timestamp) >= ${start} AS current, ${seenColumns(since)} FROM events WHERE ${ACTIVITY} AND distinct_id IN (SELECT distinct_id FROM events WHERE ${since} AND ${ACTIVITY}) GROUP BY distinct_id ORDER BY max(timestamp) DESC LIMIT 5000`;
}

/**
 * Seconds read and furthest scroll (0 to 1) per visitor and page, all-time:
 * `[id, path, seconds, depth]`.
 */
export function readingSql(range: AnalyticsRange | 'one'): string {
  let who = 'distinct_id = {id}';
  if (range !== 'one') {
    const { start, length } = windowOf(range);
    who = `distinct_id IN (SELECT distinct_id FROM events WHERE ${ACTIVITY} GROUP BY distinct_id HAVING max(timestamp) >= ${start} - ${length})`;
  }
  return `SELECT distinct_id, properties.$prev_pageview_pathname, sum(toFloat(properties.$prev_pageview_duration)), max(toFloat(properties.$prev_pageview_max_content_percentage)) FROM events WHERE event IN ('$pageview', '$pageleave') AND properties.$prev_pageview_pathname IS NOT NULL AND ${who} GROUP BY 1, 2 LIMIT 20000`;
}

/** How each visitor first arrived and their summed visit length: `[id, channel, domain, seconds]`. */
export function arrivalsSql(): string {
  return 'SELECT distinct_id, argMin($channel_type, $start_timestamp), argMin($entry_referring_domain, $start_timestamp), sum($session_duration) FROM sessions GROUP BY distinct_id LIMIT 20000';
}

const PROFILE_COLUMNS = [
  'toString(person.properties.$internal_or_test_user)',
  ...[
    'visitor_kind',
    'visitor_why',
    'visitor_mine',
    'visitor_loyalty',
    'visitor_reads',
    'visitor_depth',
    'visitor_source',
    'net_name',
    'net_kind',
    'net_asn',
    'net_org',
    'device_model',
    'device_platform_version',
    'device_arch',
    'device_gpu',
    'device_memory_gb',
    'device_cores',
    'languages',
    'connection',
    'device_touch_points',
    'device_pixel_ratio',
    'fp_id',
    'fp_confidence',
    'webrtc_ips',
    'visitor_script',
  ].map((p) => `person.properties.${p}`),
].join(', ');

/**
 * Stored person properties per id: `[id, owner, kind, why, mine, loyalty, reads,
 * depth, source, netName, netKind, netAsn, netOrg, model, platformVersion, arch,
 * gpu, memoryGb, cores, languages, connection, touchPoints, pixelRatio, fpId,
 * fpConfidence, webrtcIps, script]`.
 */
export function profilesSql(one?: 'one'): string {
  const base = `SELECT distinct_id, ${PROFILE_COLUMNS} FROM person_distinct_ids`;
  return one ? `${base} WHERE distinct_id = {id} LIMIT 1` : `${base} LIMIT 20000`;
}

/**
 * One visitor's events, newest first: `[timestamp, event, sessionId, path,
 * prevPath, prevSeconds, prevDepth, externalUrl, copiedText, webrtcIps]`.
 * The server's page views have no session; `visitor_network` carries the
 * addresses WebRTC saw on that load.
 */
export const TIMELINE_SQL = `SELECT timestamp, event, $session_id, properties.$pathname, properties.$prev_pageview_pathname, toFloat(properties.$prev_pageview_duration), toFloat(properties.$prev_pageview_max_content_percentage), properties.$external_click_url, properties.$selected_content, properties.webrtc_ips FROM events WHERE distinct_id = {id} AND event IN ('$pageview', '$pageleave', '$autocapture', '$copy_autocapture', 'server_pageview', 'visitor_network') AND ${REAL} ORDER BY timestamp DESC LIMIT 2000`;

/** One visitor's visits, newest first: `[sessionId, start, seconds, channel, domain]`. */
export const SESSIONS_SQL =
  'SELECT session_id, $start_timestamp, $session_duration, $channel_type, $entry_referring_domain FROM sessions WHERE distinct_id = {id} ORDER BY $start_timestamp DESC LIMIT 200';

/**
 * The newest Chrome major among clicks, per calendar month, all-time and the
 * same whatever the range: `[month, newest]` (`month` is its first day). A
 * version above the one Chrome could have reached by that day (see
 * `chromeCeiling` in lib/visitors/judge.ts, the same formula) is forged and
 * never counts, so it cannot hide the month's real newest.
 */
export const CHROME_SQL =
  "SELECT toStartOfMonth(timestamp), max(toInt(properties.$browser_version)) FROM events WHERE event = '$autocapture' AND properties.$browser = 'Chrome' AND toInt(properties.$browser_version) <= 122 + intDiv(dateDiff('day', toDate('2023-12-05'), toDate(timestamp)), 28) GROUP BY 1 ORDER BY 1 LIMIT 200";

/** One visitor's visits that have a recording: `[sessionId]`. */
export const RECORDINGS_SQL =
  'SELECT session_id FROM session_replay_events WHERE distinct_id = {id} GROUP BY session_id LIMIT 200';

/**
 * What links visitor ids into people, over the census window:
 * `[id, ip, webrtcIps, replaced]` distinct rows. A `vid_restored` row names in
 * `replaced` the id its browser had for one page view before its stored id
 * came back; the other rows are the addresses (as the site and as WebRTC saw
 * them) of ids whose fingerprint another id shares.
 */
export function linksSql(range: AnalyticsRange): string {
  const { start, length } = windowOf(range);
  return `SELECT distinct_id, properties.$ip, properties.webrtc_ips, properties.vid_replaced FROM events WHERE timestamp >= ${start} - ${length} AND ${REAL} AND (event = 'vid_restored' OR (event IN ('$pageview', 'visitor_network') AND distinct_id IN (SELECT distinct_id FROM person_distinct_ids WHERE person.properties.fp_id IN (SELECT person.properties.fp_id FROM person_distinct_ids WHERE person.properties.fp_id IS NOT NULL GROUP BY person.properties.fp_id HAVING count() > 1)))) GROUP BY 1, 2, 3, 4 LIMIT 20000`;
}

/** One visitor's every person property, as PostHog's JSON text: `[properties]`. */
export const PERSON_SQL =
  'SELECT person.properties FROM person_distinct_ids WHERE distinct_id = {id} LIMIT 1';

/** One visitor's every address, newest last use first: `[ip, first, last, events]`. */
export const ADDRESSES_SQL = `SELECT properties.$ip, min(timestamp), max(timestamp), count() FROM events WHERE distinct_id = {id} AND event IN ('$pageview', '$pageleave', '$autocapture', 'server_pageview', 'vid_restored', 'visitor_network') AND ${REAL} AND properties.$ip IS NOT NULL GROUP BY 1 ORDER BY 3 DESC LIMIT 200`;

/** The TLS fingerprints (JA4) of one visitor's page loads: `[ja4, first, last, count]`. */
export const JA4_SQL = `SELECT properties.tls_ja4, min(timestamp), max(timestamp), count() FROM events WHERE distinct_id = {id} AND event = 'server_pageview' AND ${REAL} AND properties.tls_ja4 IS NOT NULL GROUP BY 1 ORDER BY 3 DESC LIMIT 50`;
