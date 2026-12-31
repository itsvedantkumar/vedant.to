// The HogQL texts of lib/visitors/query.ts, pinned word for word: read.ts and
// detail.ts read their columns by position, and every query that counts
// activity filters by event name so the server's own `$set` events never count
// as a visit. A dropped filter or a reordered column fails here before it
// miscounts anyone. All of them ran against the live project on 2026-12-31 and
// gave the same numbers as the queries before them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SITE_HOST } from '@/lib/constants';
import {
  ADDRESSES_SQL,
  JA4_SQL,
  PEOPLE_KEYS,
  PERSON_SQL,
  RECORDINGS_SQL,
  SESSIONS_SQL,
  TIMELINE_SQL,
  activitySql,
  arrivalsSql,
  peopleSql,
} from '@/lib/visitors/query';

/** Never the server's own label saves, never a local test build. */
const REAL =
  "properties.$lib != 'site-server' AND NOT (properties.$host LIKE 'localhost%' OR properties.$host LIKE '127.0.0.1%')";

const ACTIVITY = `event IN ('$pageview', '$pageleave', '$autocapture', 'server_pageview') AND ${REAL}`;

const START = 'now() - INTERVAL 30 DAY';
const CUR = `timestamp >= ${START}`;
const BOTH = `(${CUR} OR (timestamp >= ${START} - INTERVAL 30 DAY AND timestamp < now() - INTERVAL 30 DAY))`;
const BUCKET = `dateDiff('day', toDate(if(${CUR}, ${START}, ${START} - INTERVAL 30 DAY)), toDate(timestamp))`;
const READ =
  "event IN ('$pageview', '$pageleave') AND properties.$prev_pageview_pathname IS NOT NULL";
const SCROLL = `${READ} AND ${CUR} AND properties.$prev_pageview_max_scroll_percentage IS NOT NULL`;
/** Text a browser wrote is cut in the query, so a long one is never sent. */
const cut = (text: string) => `substringUTF8(${text}, 1, 500)`;
const PATH = cut('properties.$pathname');
const PREV = `[${cut('toString(properties.$prev_pageview_pathname)')}]`;
/** A visitor's map holds at most 1,000 pages. */
const capped = (map: string) =>
  `tuple(arraySlice(tupleElement(${map}, 1), 1, 1000), arraySlice(tupleElement(${map}, 2), 1, 1000))`;
const NEWEST = `GROUP BY distinct_id HAVING max(timestamp) >= ${START} - INTERVAL 30 DAY ORDER BY max(timestamp) DESC LIMIT 5000`;
/** The people and arrivals queries read only the ids the activity query answers. */
const ACTIVE = `distinct_id IN (SELECT distinct_id FROM events WHERE ${ACTIVITY} ${NEWEST})`;

const COLUMNS = [
  'distinct_id',
  'min(timestamp)',
  'max(timestamp)',
  `max(timestamp) >= ${START}`,
  'uniq(toDate(timestamp))',
  "uniqIf($session_id, $session_id != '')",
  "countIf(event = '$pageview')",
  "countIf(event = '$autocapture')",
  "countIf(event = 'server_pageview')",
  "countIf(event != 'server_pageview')",
  `groupUniqArrayIf(40)(${PATH}, event = '$pageview')`,
  `groupUniqArrayIf(40)(${PATH}, event = 'server_pageview')`,
  'groupUniqArray(400)(toString(toDate(timestamp)))',
  `groupUniqArray(20)(${cut('properties.$ip')})`,
  "minIf(timestamp, event = 'server_pageview')",
  capped(
    `sumMapIf(${PREV}, [ifNull(toFloat(properties.$prev_pageview_duration), 0)], ${READ})`
  ),
  capped(
    `maxMapIf(${PREV}, [ifNull(toFloat(properties.$prev_pageview_max_content_percentage), -1)], ${READ})`
  ),
  `sumMapIf([toInt(if(${CUR}, 1, 0)) * 100000 + ${BUCKET}], [1], event = '$pageview' AND ${BOTH})`,
  `groupUniqArrayIf(200)(${PATH}, event = '$pageview' AND ${CUR} AND properties.$pathname IS NOT NULL)`,
  capped(
    `sumMapIf(${PREV}, [toFloat(properties.$prev_pageview_max_scroll_percentage)], ${SCROLL})`
  ),
  capped(`sumMapIf(${PREV}, [1], ${SCROLL})`),
  'toDate(now())',
  'toHour(now())',
  'now()',
].join(', ');

test('activitySql: one row per visitor of the range and the period before, all their events, newest first', () => {
  assert.equal(
    activitySql('30d'),
    `SELECT ${COLUMNS} FROM events WHERE ${ACTIVITY} ${NEWEST}`
  );
  // One visitor whenever last seen, the id as a value only.
  assert.equal(
    activitySql('30d', 'one'),
    `SELECT ${COLUMNS} FROM events WHERE ${ACTIVITY} AND distinct_id = {id} GROUP BY distinct_id`
  );
});

test('activitySql: today buckets by hour against yesterday up to now', () => {
  const sql = activitySql('today');
  assert.ok(
    sql.includes(
      "sumMapIf([toInt(if(timestamp >= toStartOfDay(now()), 1, 0)) * 100000 + toHour(timestamp)], [1], event = '$pageview' AND (timestamp >= toStartOfDay(now()) OR (timestamp >= toStartOfDay(now()) - INTERVAL 1 DAY AND timestamp < now() - INTERVAL 1 DAY)))"
    ),
    sql
  );
  assert.ok(
    sql.endsWith(
      'HAVING max(timestamp) >= toStartOfDay(now()) - INTERVAL 1 DAY ORDER BY max(timestamp) DESC LIMIT 5000'
    )
  );
  assert.ok(activitySql('12m').includes("dateDiff('week', "));
});

test('arrivalsSql: first arrival, all visits’ length, and the window’s visits and sources', () => {
  const cur = `$start_timestamp >= ${START}`;
  const key = `[toInt(if(${cur}, 1, 0)) * 100000 + dateDiff('day', toDate(if(${cur}, ${START}, ${START} - INTERVAL 30 DAY)), toDate($start_timestamp))]`;
  const both = `(${cur} OR ($start_timestamp >= ${START} - INTERVAL 30 DAY AND $start_timestamp < now() - INTERVAL 30 DAY))`;
  const site = "coalesce($entry_referring_domain, '$direct')";
  const sources = capped(
    `sumMapIf([concat(ifNull($channel_type, ''), '\\n', ${cut(site)})], [1], ${cur} AND ${site} != '${SITE_HOST}')`
  );
  assert.equal(
    arrivalsSql('30d'),
    `SELECT distinct_id, argMin($channel_type, $start_timestamp), argMin(${cut('$entry_referring_domain')}, $start_timestamp), sum($session_duration), sumMapIf(${key}, [1], ${both}), sumMapIf(${key}, [ifNull(toFloat($session_duration), 0)], ${both}), ${sources} FROM sessions WHERE ${ACTIVE} GROUP BY distinct_id LIMIT 5000`
  );
});

test('peopleSql: the labels and facts of the active ids, in PEOPLE_KEYS order', () => {
  assert.equal(PEOPLE_KEYS.length, 60);
  assert.equal(new Set(PEOPLE_KEYS).size, PEOPLE_KEYS.length);
  assert.equal(
    peopleSql('30d'),
    `SELECT distinct_id, ${PEOPLE_KEYS.map((k) => cut(`toString(person.properties.${k})`)).join(', ')} FROM person_distinct_ids WHERE ${ACTIVE} LIMIT 5000`
  );
  // The labels the read decides by come first, then the network.
  assert.deepEqual(PEOPLE_KEYS.slice(0, 4), [
    'visitor_kind',
    'your_wifi',
    'scripted',
    'net_ip',
  ]);
  // The removed labels are never read again.
  for (const gone of [
    'visitor_mine',
    'visitor_why',
    'visitor_script',
    '$internal_or_test_user',
  ]) {
    assert.ok(!peopleSql('30d').includes(gone), gone);
  }
});

test('one visitor’s events, visits and recordings', () => {
  assert.equal(
    TIMELINE_SQL,
    `SELECT timestamp, event, $session_id, ${PATH}, ${cut('properties.$prev_pageview_pathname')}, toFloat(properties.$prev_pageview_duration), toFloat(properties.$prev_pageview_max_content_percentage), ${cut('properties.$external_click_url')}, ${cut('properties.$selected_content')}, ${cut('properties.webrtc_ips')} FROM events WHERE distinct_id = {id} AND event IN ('$pageview', '$pageleave', '$autocapture', '$copy_autocapture', 'server_pageview', 'visitor_network') AND ` +
      REAL +
      ' ORDER BY timestamp DESC LIMIT 2000'
  );
  assert.equal(
    SESSIONS_SQL,
    `SELECT session_id, $start_timestamp, $session_duration, $channel_type, ${cut('$entry_referring_domain')} FROM sessions WHERE distinct_id = {id} ORDER BY $start_timestamp DESC LIMIT 200`
  );
  assert.equal(
    RECORDINGS_SQL,
    'SELECT session_id FROM session_replay_events WHERE distinct_id = {id} GROUP BY session_id LIMIT 200'
  );
});

test('one visitor’s whole person, addresses and TLS fingerprints, the id only as a value', () => {
  assert.equal(
    PERSON_SQL,
    'SELECT person.properties FROM person_distinct_ids WHERE distinct_id = {id} LIMIT 1'
  );
  assert.equal(
    ADDRESSES_SQL,
    `SELECT ${cut('properties.$ip')}, min(timestamp), max(timestamp), count() FROM events WHERE distinct_id = {id} AND event IN ('$pageview', '$pageleave', '$autocapture', 'server_pageview', 'vid_restored', 'visitor_network') AND ` +
      REAL +
      ' AND properties.$ip IS NOT NULL GROUP BY 1 ORDER BY 3 DESC LIMIT 200'
  );
  assert.equal(
    JA4_SQL,
    `SELECT ${cut('properties.tls_ja4')}, min(timestamp), max(timestamp), count() FROM events WHERE distinct_id = {id} AND event = 'server_pageview' AND ` +
      REAL +
      ' AND properties.tls_ja4 IS NOT NULL GROUP BY 1 ORDER BY 3 DESC LIMIT 50'
  );
});
