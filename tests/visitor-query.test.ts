// The HogQL texts of lib/visitors/query.ts, pinned word for word: census.ts
// reads their columns by position, and every one of them filters by event
// name so the server's own `$set` events never count as activity. A dropped
// filter or a reordered column fails here before it mislabels anyone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CHROME_SQL,
  OWNER_DAYS,
  RECORDINGS_SQL,
  SESSIONS_SQL,
  TIMELINE_SQL,
  arrivalsSql,
  profilesSql,
  readingSql,
  seenSql,
} from '@/lib/visitors/query';

const OWNER =
  "SELECT properties.$ip, toDate(timestamp) FROM events WHERE event = '$pageview' AND distinct_id IN (SELECT distinct_id FROM person_distinct_ids WHERE toString(person.properties.$internal_or_test_user) = 'true')";

const COLUMNS =
  "uniq($session_id), uniq(toDate(timestamp)), countIf(event = '$pageview'), countIf(event = '$autocapture'), argMax(properties.$ip, timestamp), argMax(properties.$geoip_city_name, timestamp), argMax(properties.$geoip_subdivision_1_name, timestamp), argMax(properties.$geoip_country_code, timestamp), argMax(properties.$geoip_country_name, timestamp), argMax(properties.$geoip_time_zone, timestamp), argMax(properties.$timezone, timestamp), argMax(properties.$device_type, timestamp), argMax(properties.$device, timestamp), argMax(properties.$os, timestamp), argMax(properties.$os_version, timestamp), argMax(properties.$browser, timestamp), argMax(toInt(properties.$browser_version), timestamp), argMax(properties.$browser_language, timestamp), argMax(properties.$screen_width, timestamp), argMax(properties.$screen_height, timestamp), argMax(properties.$webview_app, timestamp), argMax(properties.$virt_traffic_type, timestamp), argMax(properties.$virt_bot_name, timestamp), groupUniqArrayIf(40)(properties.$pathname, event = '$pageview'), " +
  `groupUniqArrayIf(5)(properties.$ip, (properties.$ip, toDate(timestamp)) IN (${OWNER})), ` +
  'argMax(toFloat(properties.$geoip_accuracy_radius), timestamp), now()';

const ACTIVITY = "event IN ('$pageview', '$pageleave', '$autocapture')";

const PROFILE =
  'toString(person.properties.$internal_or_test_user), person.properties.visitor_kind, person.properties.visitor_why, person.properties.visitor_mine, person.properties.visitor_loyalty, person.properties.visitor_reads, person.properties.visitor_depth, person.properties.visitor_source, person.properties.net_name, person.properties.net_kind, person.properties.net_asn, person.properties.net_org, person.properties.device_model, person.properties.device_platform_version, person.properties.device_arch, person.properties.device_gpu, person.properties.device_memory_gb, person.properties.device_cores, person.properties.languages, person.properties.connection, person.properties.device_touch_points, person.properties.device_pixel_ratio';

test('OWNER_DAYS: page views of browsers marked as the owner’s', () => {
  assert.equal(OWNER_DAYS, OWNER);
});

test('seenSql: one row per visitor of the range and the period before, newest first', () => {
  assert.equal(
    seenSql('30d'),
    `SELECT distinct_id, min(timestamp), max(timestamp), max(timestamp) >= now() - INTERVAL 30 DAY AS current, ${COLUMNS} FROM events WHERE ${ACTIVITY} GROUP BY distinct_id HAVING max(timestamp) >= now() - INTERVAL 30 DAY - INTERVAL 30 DAY ORDER BY max(timestamp) DESC LIMIT 5000`
  );
  assert.equal(
    seenSql('one'),
    `SELECT distinct_id, min(timestamp), max(timestamp), 1 AS current, ${COLUMNS} FROM events WHERE ${ACTIVITY} AND distinct_id = {id} GROUP BY distinct_id LIMIT 1`
  );
});

test('readingSql: seconds and furthest scroll per visitor and page', () => {
  assert.equal(
    readingSql('30d'),
    `SELECT distinct_id, properties.$prev_pageview_pathname, sum(toFloat(properties.$prev_pageview_duration)), max(toFloat(properties.$prev_pageview_max_content_percentage)) FROM events WHERE event IN ('$pageview', '$pageleave') AND properties.$prev_pageview_pathname IS NOT NULL AND distinct_id IN (SELECT distinct_id FROM events WHERE ${ACTIVITY} GROUP BY distinct_id HAVING max(timestamp) >= now() - INTERVAL 30 DAY - INTERVAL 30 DAY) GROUP BY 1, 2 LIMIT 20000`
  );
});

test('arrivalsSql: how each visitor first arrived', () => {
  assert.equal(
    arrivalsSql(),
    'SELECT distinct_id, argMin($channel_type, $start_timestamp), argMin($entry_referring_domain, $start_timestamp), sum($session_duration) FROM sessions GROUP BY distinct_id LIMIT 20000'
  );
});

test('profilesSql: stored labels and device facts, for everyone or one id', () => {
  assert.equal(
    profilesSql(),
    `SELECT distinct_id, ${PROFILE} FROM person_distinct_ids LIMIT 20000`
  );
  assert.equal(
    profilesSql('one'),
    `SELECT distinct_id, ${PROFILE} FROM person_distinct_ids WHERE distinct_id = {id} LIMIT 1`
  );
});

test('one visitor’s events, visits and recordings', () => {
  assert.equal(
    TIMELINE_SQL,
    "SELECT timestamp, event, $session_id, properties.$pathname, properties.$prev_pageview_pathname, toFloat(properties.$prev_pageview_duration), toFloat(properties.$prev_pageview_max_content_percentage), properties.$external_click_url, properties.$selected_content FROM events WHERE distinct_id = {id} AND event IN ('$pageview', '$pageleave', '$autocapture', '$copy_autocapture') ORDER BY timestamp DESC LIMIT 2000"
  );
  assert.equal(
    SESSIONS_SQL,
    'SELECT session_id, $start_timestamp, $session_duration, $channel_type, $entry_referring_domain FROM sessions WHERE distinct_id = {id} ORDER BY $start_timestamp DESC LIMIT 200'
  );
  assert.equal(
    RECORDINGS_SQL,
    'SELECT session_id FROM session_replay_events WHERE distinct_id = {id} GROUP BY session_id LIMIT 200'
  );
});

test('CHROME_SQL: the newest believable Chrome among clicks, per month, whatever the range', () => {
  assert.equal(
    CHROME_SQL,
    "SELECT toStartOfMonth(timestamp), max(toInt(properties.$browser_version)) FROM events WHERE event = '$autocapture' AND properties.$browser = 'Chrome' AND toInt(properties.$browser_version) <= 122 + intDiv(dateDiff('day', toDate('2023-12-05'), toDate(timestamp)), 28) GROUP BY 1 ORDER BY 1 LIMIT 200"
  );
});
