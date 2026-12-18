// The HogQL texts the visitor census and the one-visitor page run. Fixed
// templates: the range's window is the only interpolated text, and a visitor id
// travels only as the `{id}` value. Every query filters by event name, so the
// server's own `$set` events never count as activity. Column order is the
// contract with lib/visitors/census.ts.
import { windowOf } from '@/lib/posthog/query';
import type { AnalyticsRange } from '@/lib/validation';

/** Every address and day of a page view by a browser marked as the owner's. */
export const OWNER_DAYS =
  "SELECT properties.$ip, toDate(timestamp) FROM events WHERE event = '$pageview' AND distinct_id IN (SELECT distinct_id FROM person_distinct_ids WHERE toString(person.properties.$internal_or_test_user) = 'true')";

const ACTIVITY = "event IN ('$pageview', '$pageleave', '$autocapture')";

const SEEN_COLUMNS =
  'uniq($session_id), uniq(toDate(timestamp)), ' +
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
  'argMax(toFloat(properties.$geoip_accuracy_radius), timestamp), now()';

/**
 * One row per visitor seen in the range or the period before it, newest first:
 * `[id, first, last, current, sessions, days, views, clicks, ip, city, region,
 * countryCode, country, geoZone, zone, deviceType, device, os, osVersion,
 * browser, browserVersion, language, screenWidth, screenHeight, webviewApp,
 * traffic, botName, paths, shared, radiusKm, now]`. `shared` holds up to five
 * addresses the visitor used on a day the owner's browsers used them;
 * `radiusKm` is GeoIP's own accuracy radius for the latest place. `'one'` is
 * the same row for the visitor `{id}`, all-time.
 */
export function seenSql(range: AnalyticsRange | 'one'): string {
  if (range === 'one') {
    return `SELECT distinct_id, min(timestamp), max(timestamp), 1 AS current, ${SEEN_COLUMNS} FROM events WHERE ${ACTIVITY} AND distinct_id = {id} GROUP BY distinct_id LIMIT 1`;
  }
  const { start, length } = windowOf(range);
  return `SELECT distinct_id, min(timestamp), max(timestamp), max(timestamp) >= ${start} AS current, ${SEEN_COLUMNS} FROM events WHERE ${ACTIVITY} GROUP BY distinct_id HAVING max(timestamp) >= ${start} - ${length} ORDER BY max(timestamp) DESC LIMIT 5000`;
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
  ].map((p) => `person.properties.${p}`),
].join(', ');

/**
 * Stored person properties per id: `[id, owner, kind, why, mine, loyalty, reads,
 * depth, source, netName, netKind, netAsn, netOrg, model, platformVersion, arch,
 * gpu, memoryGb, cores, languages, connection, touchPoints, pixelRatio]`.
 */
export function profilesSql(one?: 'one'): string {
  const base = `SELECT distinct_id, ${PROFILE_COLUMNS} FROM person_distinct_ids`;
  return one ? `${base} WHERE distinct_id = {id} LIMIT 1` : `${base} LIMIT 20000`;
}

/**
 * One visitor's events, newest first: `[timestamp, event, sessionId, path,
 * prevPath, prevSeconds, prevDepth, externalUrl, copiedText]`.
 */
export const TIMELINE_SQL =
  "SELECT timestamp, event, $session_id, properties.$pathname, properties.$prev_pageview_pathname, toFloat(properties.$prev_pageview_duration), toFloat(properties.$prev_pageview_max_content_percentage), properties.$external_click_url, properties.$selected_content FROM events WHERE distinct_id = {id} AND event IN ('$pageview', '$pageleave', '$autocapture', '$copy_autocapture') ORDER BY timestamp DESC LIMIT 2000";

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
