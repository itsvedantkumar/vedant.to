// The HogQL texts of lib/visitors/query.ts, pinned word for word: census.ts
// reads their columns by position, and every one of them filters by event
// name so the server's own `$set` events never count as activity. A dropped
// filter or a reordered column fails here before it mislabels anyone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ADDRESSES_SQL,
  CHROME_SQL,
  JA4_SQL,
  OWNER_DAYS,
  PERSON_SQL,
  RECORDINGS_SQL,
  SESSIONS_SQL,
  TIMELINE_SQL,
  arrivalsSql,
  linksSql,
  profilesSql,
  readingSql,
  seenSql,
} from '@/lib/visitors/query';

/** Never the server's own label saves, never a local test build. */
const REAL =
  "properties.$lib != 'site-server' AND NOT (properties.$host LIKE 'localhost%' OR properties.$host LIKE '127.0.0.1%')";

const OWNER =
  "SELECT properties.$ip, toDate(timestamp) FROM events WHERE event IN ('$pageview', 'server_pageview') AND timestamp >= now() - INTERVAL 400 DAY AND " +
  REAL +
  " AND distinct_id IN (SELECT distinct_id FROM person_distinct_ids WHERE toString(person.properties.$internal_or_test_user) = 'true')";

const columns = (within: string) =>
  "uniqIf($session_id, $session_id != ''), uniq(toDate(timestamp)), countIf(event = '$pageview'), countIf(event = '$autocapture'), argMax(properties.$ip, timestamp), argMax(properties.$geoip_city_name, timestamp), argMax(properties.$geoip_subdivision_1_name, timestamp), argMax(properties.$geoip_country_code, timestamp), argMax(properties.$geoip_country_name, timestamp), argMax(properties.$geoip_time_zone, timestamp), argMax(properties.$timezone, timestamp), argMax(properties.$device_type, timestamp), argMax(properties.$device, timestamp), argMax(properties.$os, timestamp), argMax(properties.$os_version, timestamp), argMax(properties.$browser, timestamp), argMax(toInt(properties.$browser_version), timestamp), argMax(properties.$browser_language, timestamp), argMax(properties.$screen_width, timestamp), argMax(properties.$screen_height, timestamp), argMax(properties.$webview_app, timestamp), argMax(properties.$virt_traffic_type, timestamp), argMax(properties.$virt_bot_name, timestamp), groupUniqArrayIf(40)(properties.$pathname, event = '$pageview'), " +
  `groupUniqArrayIf(5)(properties.$ip, (properties.$ip, toDate(timestamp)) IN (${OWNER})), ` +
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
  // What else the script sent, outside the activity filter (its facts), read
  // only over the census window: never a scan of every script event ever.
  "toInt(distinct_id IN (SELECT distinct_id FROM events WHERE properties.$lib = 'web' AND event IN ('$set', 'visitor_network', 'vid_restored', '$web_vitals', '$exception') AND " +
  within +
  ' AND ' +
  REAL +
  ')), ' +
  "minIf(timestamp, event = 'server_pageview'), now()";

const ACTIVITY = `event IN ('$pageview', '$pageleave', '$autocapture', 'server_pageview') AND ${REAL}`;

const PROFILE =
  'toString(person.properties.$internal_or_test_user), person.properties.visitor_kind, person.properties.visitor_why, person.properties.visitor_mine, person.properties.visitor_loyalty, person.properties.visitor_reads, person.properties.visitor_depth, person.properties.visitor_source, person.properties.net_name, person.properties.net_kind, person.properties.net_asn, person.properties.net_org, person.properties.device_model, person.properties.device_platform_version, person.properties.device_arch, person.properties.device_gpu, person.properties.device_memory_gb, person.properties.device_cores, person.properties.languages, person.properties.connection, person.properties.device_touch_points, person.properties.device_pixel_ratio, person.properties.fp_id, person.properties.fp_confidence, person.properties.webrtc_ips, person.properties.visitor_script';

test('OWNER_DAYS: page views of browsers marked as the owner’s in 400 days, never a label save or a local build', () => {
  assert.equal(OWNER_DAYS, OWNER);
});

test('seenSql: one row per visitor of the range and the period before, all their events, newest first', () => {
  const since = 'timestamp >= now() - INTERVAL 30 DAY - INTERVAL 30 DAY';
  // Only visitors active in the window are aggregated: never every visitor ever.
  assert.equal(
    seenSql('30d'),
    `SELECT distinct_id, min(timestamp), max(timestamp), max(timestamp) >= now() - INTERVAL 30 DAY AS current, ${columns(since)} FROM events WHERE ${ACTIVITY} AND distinct_id IN (SELECT distinct_id FROM events WHERE ${since} AND ${ACTIVITY}) GROUP BY distinct_id ORDER BY max(timestamp) DESC LIMIT 5000`
  );
  assert.equal(
    seenSql('one'),
    `SELECT distinct_id, min(timestamp), max(timestamp), 1 AS current, ${columns('distinct_id = {id}')} FROM events WHERE ${ACTIVITY} AND distinct_id = {id} GROUP BY distinct_id LIMIT 1`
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
    "SELECT timestamp, event, $session_id, properties.$pathname, properties.$prev_pageview_pathname, toFloat(properties.$prev_pageview_duration), toFloat(properties.$prev_pageview_max_content_percentage), properties.$external_click_url, properties.$selected_content, properties.webrtc_ips FROM events WHERE distinct_id = {id} AND event IN ('$pageview', '$pageleave', '$autocapture', '$copy_autocapture', 'server_pageview', 'visitor_network') AND " +
      REAL +
      ' ORDER BY timestamp DESC LIMIT 2000'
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

test('linksSql: restores, and the addresses of ids that share a fingerprint, in the census window', () => {
  assert.equal(
    linksSql('30d'),
    'SELECT distinct_id, properties.$ip, properties.webrtc_ips, properties.vid_replaced FROM events WHERE timestamp >= now() - INTERVAL 30 DAY - INTERVAL 30 DAY AND ' +
      REAL +
      " AND (event = 'vid_restored' OR (event IN ('$pageview', 'visitor_network') AND distinct_id IN (SELECT distinct_id FROM person_distinct_ids WHERE person.properties.fp_id IN (SELECT person.properties.fp_id FROM person_distinct_ids WHERE person.properties.fp_id IS NOT NULL GROUP BY person.properties.fp_id HAVING count() > 1)))) GROUP BY 1, 2, 3, 4 LIMIT 20000"
  );
  assert.ok(
    linksSql('today').includes('timestamp >= toStartOfDay(now()) - INTERVAL 1 DAY')
  );
});

test('one visitor’s whole person, addresses and TLS fingerprints, the id only as a value', () => {
  assert.equal(
    PERSON_SQL,
    'SELECT person.properties FROM person_distinct_ids WHERE distinct_id = {id} LIMIT 1'
  );
  assert.equal(
    ADDRESSES_SQL,
    "SELECT properties.$ip, min(timestamp), max(timestamp), count() FROM events WHERE distinct_id = {id} AND event IN ('$pageview', '$pageleave', '$autocapture', 'server_pageview', 'vid_restored', 'visitor_network') AND " +
      REAL +
      ' AND properties.$ip IS NOT NULL GROUP BY 1 ORDER BY 3 DESC LIMIT 200'
  );
  assert.equal(
    JA4_SQL,
    "SELECT properties.tls_ja4, min(timestamp), max(timestamp), count() FROM events WHERE distinct_id = {id} AND event = 'server_pageview' AND " +
      REAL +
      ' AND properties.tls_ja4 IS NOT NULL GROUP BY 1 ORDER BY 3 DESC LIMIT 50'
  );
});
