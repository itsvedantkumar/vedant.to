// The agent link (app/api/diary/mcp/**, lib/diary/agent.ts): an MCP server
// over streamable HTTP that adds, reads, searches and deletes diary entries,
// driven against the in-memory Upstash fake with a real diary built from the
// real crypto. Outside production the diary is http://diary.localhost.
import { afterEach, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { stub } from '@/tests/alias-hook.mjs';
import { limiter, resetLimiter } from '@/tests/fakes/ratelimit';
import { setRedis } from '@/tests/fakes/redis';
import { FakeRedis } from '@/tests/helpers/fake-upstash';
import {
  agentSecretHash,
  agentWrapId,
  entryAad,
  generateRecoveryKeyPair,
  importDataKey,
  kekFromAgentSecret,
  kekFromPrf,
  open,
  newAgentToken,
  newDataKeyBytes,
  newEntryId,
  seal,
  wrapForPasskey,
  wrapForRecovery,
} from '@/lib/diary/crypto.mjs';
import { DIARY_AGENT_BODY_MAX } from '@/lib/validation';
import { isoIn } from '@/lib/diary/day';

const fake = new FakeRedis();
stub('@/lib/redis', '@/tests/fakes/redis');
stub('@upstash/ratelimit', '@/tests/fakes/ratelimit');
setRedis(fake);

// Dynamic, not static: the stubs above have to be in place before the routes
// and their imports load, and static imports are hoisted above them.
const pathRoute = await import('@/app/api/diary/mcp/[token]/route');
const headerRoute = await import('@/app/api/diary/mcp/route');
const store = await import('@/lib/diary/store');
const { NextRequest } = await import('next/server');

// 2026-12-11 19:42 in Asia/Kolkata (+05:30).
const NOW = Date.UTC(2026, 11, 11, 14, 12);
const TZ = 'Asia/Kolkata';
const HOST = 'diary.localhost:3000';
const ORIGIN = `http://${HOST}`;
/** The stored hash of the data-key proof; the agent link never uses it. */
const MANAGE = 'm'.repeat(43);

type Diary = { id: string; token: string; key: CryptoKey };
let diary: Diary;

/** A diary with one passkey and one agent connection, as the browser makes them. */
async function makeDiary(): Promise<Diary> {
  const raw = newDataKeyBytes();
  const { publicJwk } = await generateRecoveryKeyPair();
  const passkeyKek = await kekFromPrf(crypto.getRandomValues(new Uint8Array(32)));
  await fake.hset('diary:cred-cids', { ['c'.repeat(43)]: 'passkey' });
  await store.initDiary(
    'c'.repeat(43),
    await wrapForPasskey(passkeyKek, raw, 'c'.repeat(43)),
    await wrapForRecovery(publicJwk, raw),
    MANAGE
  );
  const { id, secret, token } = newAgentToken();
  const wrap = await wrapForPasskey(
    await kekFromAgentSecret(secret),
    raw,
    agentWrapId(id)
  );
  const added = await store.addAgent(id, {
    v: 1,
    hash: await agentSecretHash(secret),
    wrap,
    label: 'instinct',
    tz: TZ,
    at: NOW - 86_400_000,
  });
  assert.equal(added, 'added');
  return { id, token, key: await importDataKey(raw) };
}

beforeEach(async () => {
  fake.reset();
  resetLimiter();
  mock.timers.enable({ apis: ['Date'], now: NOW });
  diary = await makeDiary();
  fake.calls.length = 0;
});

afterEach(() => {
  mock.timers.reset();
});

type Send = {
  method?: 'GET' | 'POST';
  body?: unknown;
  raw?: string;
  token?: string;
  /** Send the token as `Authorization: Bearer` to /api/diary/mcp. */
  bearer?: boolean;
  host?: string;
  origin?: string | null;
  contentType?: string;
  /** The content-length header; null sends none, as a chunked client does. */
  length?: string | null;
  headers?: Record<string, string>;
};

async function send(s: Send = {}) {
  const token = s.token ?? diary.token;
  const host = s.host ?? HOST;
  const headers = new Headers({
    host,
    'x-vercel-forwarded-for': '203.0.113.9',
    ...s.headers,
  });
  if (s.origin) headers.set('origin', s.origin);
  if (s.bearer) headers.set('authorization', `Bearer ${token}`);
  const method = s.method ?? 'POST';
  const text = s.raw ?? (s.body === undefined ? undefined : JSON.stringify(s.body));
  if (text !== undefined) {
    headers.set('content-type', s.contentType ?? 'application/json');
    if (s.length !== null) {
      headers.set('content-length', s.length ?? String(Buffer.byteLength(text)));
    }
  }
  const path = s.bearer ? '/api/diary/mcp' : `/api/diary/mcp/${token}`;
  const req = new NextRequest(`http://${host}${path}`, { method, headers, body: text });
  const res = s.bearer
    ? await (method === 'GET' ? headerRoute.GET(req) : headerRoute.POST(req))
    : await (method === 'GET' ? pathRoute.GET : pathRoute.POST)(req, {
        params: Promise.resolve({ token }),
      });
  const body = await res.text();
  const json = res.headers.get('content-type')?.startsWith('application/json')
    ? JSON.parse(body)
    : null;
  return { res, status: res.status, body, json };
}

let rpcId = 0;
async function rpc(method: string, params?: unknown, s: Send = {}) {
  return send({ ...s, body: { jsonrpc: '2.0', id: ++rpcId, method, params } });
}

type ToolResult = {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
};

async function tool(
  name: string,
  args: Record<string, unknown> = {}
): Promise<ToolResult> {
  const r = await rpc('tools/call', { name, arguments: args });
  assert.equal(r.status, 200, r.body);
  assert.equal(r.json.error, undefined, r.body);
  return r.json.result;
}

type Entry = {
  id: string;
  day: string;
  time: string;
  text?: string;
  unreadable?: boolean;
};
const entriesOf = (r: ToolResult) => r.structuredContent?.entries as Entry[];

// --- protocol -----------------------------------------------------------------

test('initialize echoes a supported version and lists the tools', async () => {
  const init = await rpc('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  });
  assert.equal(init.status, 200);
  assert.equal(init.res.headers.get('cache-control'), 'no-store');
  assert.equal(init.res.headers.get('mcp-session-id'), null);
  const { result } = init.json;
  assert.equal(result.protocolVersion, '2025-06-18');
  assert.deepEqual(result.capabilities, { tools: { listChanged: false } });
  assert.equal(typeof result.serverInfo.name, 'string');
  assert.match(result.instructions, /add_entry/);
  assert.match(result.instructions, /search_entries/);
  assert.ok(!result.instructions.includes(diary.token.split('.')[1]));

  const old = await rpc('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
  });
  assert.equal(old.json.result.protocolVersion, '2025-11-25');

  const note = await send({
    body: { jsonrpc: '2.0', method: 'notifications/initialized' },
  });
  assert.equal(note.status, 202);
  assert.equal(note.body, '');

  const ping = await rpc('ping');
  assert.deepEqual(ping.json.result, {});

  const list = await rpc('tools/list');
  const tools = list.json.result.tools as {
    name: string;
    description: string;
    inputSchema: { type: string; properties: Record<string, unknown> };
    annotations: { readOnlyHint: boolean; destructiveHint?: boolean };
  }[];
  assert.deepEqual(tools.map((t) => t.name).sort(), [
    'add_entry',
    'delete_entry',
    'list_days',
    'read_entries',
    'search_entries',
  ]);
  for (const t of tools) {
    assert.equal(t.inputSchema.type, 'object');
    assert.ok(t.description.length > 40);
  }
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  assert.ok(byName.add_entry.inputSchema.properties.text);
  assert.equal(byName.read_entries.annotations.readOnlyHint, true);
  assert.equal(byName.delete_entry.annotations.destructiveHint, true);
});

test('unknown method is -32601; a batch is 400; garbage is a parse error', async () => {
  const unknown = await rpc('resources/list');
  assert.equal(unknown.status, 200);
  assert.equal(unknown.json.error.code, -32601);

  const batch = await send({ body: [{ jsonrpc: '2.0', id: 1, method: 'ping' }] });
  assert.equal(batch.status, 400);
  assert.equal(batch.json.error.code, -32600);

  const garbage = await send({ raw: '{not json' });
  assert.equal(garbage.status, 400);
  assert.equal(garbage.json.error.code, -32700);

  const unknownTool = await rpc('tools/call', { name: 'drop_table', arguments: {} });
  assert.equal(unknownTool.json.error.code, -32602);
});

test('2026-07-28: stateless requests, discover, header rules', async () => {
  const meta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  const modern = (method: string, extra: Record<string, string> = {}) => ({
    headers: { 'mcp-protocol-version': '2026-07-28', 'mcp-method': method, ...extra },
  });

  const discover = await rpc(
    'server/discover',
    { _meta: meta },
    modern('server/discover')
  );
  assert.equal(discover.status, 200, discover.body);
  const d = discover.json.result;
  assert.equal(d.resultType, 'complete');
  assert.ok(d.supportedVersions.includes('2026-07-28'));
  assert.ok(d.supportedVersions.includes('2025-03-26'));
  assert.equal(d.cacheScope, 'private');
  assert.equal(typeof d.ttlMs, 'number');
  assert.equal(typeof d._meta['io.modelcontextprotocol/serverInfo'].name, 'string');

  const add = await rpc(
    'tools/call',
    { name: 'add_entry', arguments: { text: 'stateless hello' }, _meta: meta },
    modern('tools/call', { 'mcp-name': 'add_entry' })
  );
  assert.equal(add.status, 200, add.body);
  assert.equal(add.json.result.resultType, 'complete');
  assert.ok(add.json.result._meta['io.modelcontextprotocol/serverInfo']);
  assert.equal(add.json.result.isError, undefined);

  // Mcp-Name may come base64-encoded.
  const encoded = await rpc(
    'tools/call',
    { name: 'list_days', arguments: {}, _meta: meta },
    modern('tools/call', {
      'mcp-name': `=?base64?${Buffer.from('list_days').toString('base64')}?=`,
    })
  );
  assert.equal(encoded.status, 200, encoded.body);

  const nameMismatch = await rpc(
    'tools/call',
    { name: 'delete_entry', arguments: { id: 'A'.repeat(16) }, _meta: meta },
    modern('tools/call', { 'mcp-name': 'read_entries' })
  );
  assert.equal(nameMismatch.status, 400);
  assert.equal(nameMismatch.json.error.code, -32020);

  const methodMismatch = await rpc(
    'tools/list',
    { _meta: meta },
    modern('server/discover')
  );
  assert.equal(methodMismatch.status, 400);
  assert.equal(methodMismatch.json.error.code, -32020);

  const versionMismatch = await rpc(
    'tools/list',
    { _meta: meta },
    { headers: { 'mcp-protocol-version': '2025-11-25', 'mcp-method': 'tools/list' } }
  );
  assert.equal(versionMismatch.status, 400);
  assert.equal(versionMismatch.json.error.code, -32020);

  const noCaps = await rpc(
    'tools/list',
    { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } },
    modern('tools/list')
  );
  assert.equal(noCaps.status, 400);
  assert.equal(noCaps.json.error.code, -32602);

  const unsupported = await rpc('tools/list', undefined, {
    headers: { 'mcp-protocol-version': '2099-01-01' },
  });
  assert.equal(unsupported.status, 400);
  assert.equal(unsupported.json.error.code, -32022);
  assert.equal(unsupported.json.error.data.requested, '2099-01-01');
  assert.ok(unsupported.json.error.data.supported.includes('2026-07-28'));

  const unknown = await rpc('ping', { _meta: meta }, modern('ping'));
  assert.equal(unknown.status, 404);
  assert.equal(unknown.json.error.code, -32601);
});

// --- tools --------------------------------------------------------------------

test('add then read: the text and the time in the connection zone', async () => {
  const added = await tool('add_entry', {
    text: '  walked to the lake, cold and bright  ',
  });
  assert.equal(added.isError, undefined);
  const { id, day, time } = added.structuredContent as Entry;
  assert.equal(day, '2026-12-11');
  assert.equal(time, '7:42 pm');
  assert.match(added.content[0].text, /7:42 pm/);

  const read = await tool('read_entries');
  const [entry] = entriesOf(read);
  assert.deepEqual(
    { id: entry.id, day: entry.day, time: entry.time, text: entry.text },
    {
      id,
      day: '2026-12-11',
      time: '7:42 pm',
      text: 'walked to the lake, cold and bright',
    }
  );
  assert.match(read.content[0].text, /walked to the lake/);
  assert.match(read.content[0].text, new RegExp(id));
});

test('the stored entry is ciphertext only, sealed with via and local at', async () => {
  await tool('add_entry', { text: 'marmalade is the secret word' });
  const stored = [...(fake.hashes.get('diary:entries')?.values() ?? [])];
  assert.equal(stored.length, 1);
  assert.ok(!stored[0].includes('marmalade'));
  const [listed] = await store.allEntries();
  assert.equal(listed.a, NOW);
  const plain = JSON.parse(await open(diary.key, listed, entryAad(listed.id)));
  assert.deepEqual(plain, {
    v: 1,
    text: 'marmalade is the secret word',
    at: '2026-12-11T19:42:00+05:30',
    via: 'instinct',
  });
});

test('at: wall time in the zone, an explicit offset, the future and the distant past', async () => {
  const wall = await tool('add_entry', { text: 'breakfast', at: '2026-12-10T08:30' });
  assert.deepEqual(
    [(wall.structuredContent as Entry).day, (wall.structuredContent as Entry).time],
    ['2026-12-10', '8:30 am']
  );
  const offset = await tool('add_entry', { text: 'call', at: '2026-12-10T08:30:00Z' });
  assert.equal((offset.structuredContent as Entry).time, '2:00 pm');

  const soon = await tool('add_entry', { text: 'almost now', at: '2026-12-11T19:45' });
  assert.equal(soon.isError, undefined);
  const future = await tool('add_entry', { text: 'later', at: '2026-12-11T20:00' });
  assert.equal(future.isError, true);
  const past = await tool('add_entry', { text: 'y2k', at: '1999-12-31T23:00:00Z' });
  assert.equal(past.isError, true);
  const bad = await tool('add_entry', { text: '' });
  assert.equal(bad.isError, true);

  const read = await tool('read_entries', { from: '2026-12-10', to: '2026-12-10' });
  assert.deepEqual(
    entriesOf(read).map((e) => [e.text, e.time]),
    [
      ['breakfast', '8:30 am'],
      ['call', '2:00 pm'],
    ]
  );
});

test('read_entries defaults to the last 7 days; list_days counts per day', async () => {
  await tool('add_entry', { text: 'old', at: '2026-12-01T10:00' });
  await tool('add_entry', { text: 'one', at: '2026-12-05T10:00' });
  await tool('add_entry', { text: 'two', at: '2026-12-05T11:00' });
  await tool('add_entry', { text: 'three' });

  const recent = await tool('read_entries');
  assert.deepEqual(
    entriesOf(recent).map((e) => e.text),
    ['one', 'two', 'three']
  );

  const days = await tool('list_days');
  assert.deepEqual(days.structuredContent?.days, [
    { day: '2026-12-01', entries: 1 },
    { day: '2026-12-05', entries: 2 },
    { day: '2026-12-11', entries: 1 },
  ]);
  const ranged = await tool('list_days', { from: '2026-12-02', to: '2026-12-05' });
  assert.deepEqual(ranged.structuredContent?.days, [{ day: '2026-12-05', entries: 2 }]);

  const backwards = await tool('read_entries', { from: '2026-12-05', to: '2026-12-01' });
  assert.equal(backwards.isError, true);
});

test('search is case-insensitive, newest first', async () => {
  await tool('add_entry', { text: 'Coffee with R', at: '2026-12-09T09:00' });
  await tool('add_entry', { text: 'no match here', at: '2026-12-10T09:00' });
  await tool('add_entry', { text: 'too much coffee today' });
  const found = await tool('search_entries', { query: 'COFFEE' });
  assert.deepEqual(
    entriesOf(found).map((e) => e.text),
    ['too much coffee today', 'Coffee with R']
  );
  const limited = await tool('search_entries', { query: 'coffee', limit: 1 });
  assert.equal(entriesOf(limited).length, 1);
  const none = await tool('search_entries', { query: 'tea' });
  assert.deepEqual(entriesOf(none), []);
});

test('delete removes an entry; an unknown id is a tool error', async () => {
  const added = await tool('add_entry', { text: 'regret this' });
  const { id } = added.structuredContent as Entry;
  const gone = await tool('delete_entry', { id });
  assert.equal(gone.isError, undefined);
  assert.deepEqual(entriesOf(await tool('read_entries')), []);
  const again = await tool('delete_entry', { id });
  assert.equal(again.isError, true);
  const malformed = await tool('delete_entry', { id: 'nope' });
  assert.equal(malformed.isError, true);
});

test('an entry that does not open is reported unreadable, not a crash', async () => {
  await tool('add_entry', { text: 'fine' });
  const other = await importDataKey(newDataKeyBytes());
  const id = 'Z'.repeat(16);
  assert.equal(
    await store.addEntry(id, NOW - 60_000, await seal(other, 'x', entryAad(id))),
    'added'
  );
  const read = await tool('read_entries');
  const entries = entriesOf(read);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].unreadable, true);
  assert.equal(entries[1].text, 'fine');
  const found = await tool('search_entries', { query: 'fine' });
  assert.equal(entriesOf(found).length, 1);
});

test('the largest entry an agent can send is stored and the diary still reads', async () => {
  await tool('add_entry', { text: 'before' });
  // JSON escapes each control character to 6 bytes: the worst case for size.
  const text = `x${'\u0001'.repeat(19_999)}`;
  const saved = await tool('add_entry', { text });
  assert.equal(saved.isError, undefined, saved.content[0].text);
  const read = await tool('read_entries');
  assert.deepEqual(
    entriesOf(read).map((e) => e.text),
    ['before', text]
  );
  assert.equal(entriesOf(await tool('search_entries', { query: 'before' })).length, 1);
  assert.equal((await store.listTimeline({ limit: 10 })).entries.length, 2);
  assert.equal((await store.exportAll()).entries.length, 2);
});

test('an entry at a taken instant costs one store script, not one per millisecond', async () => {
  await tool('add_entry', { text: 'first', at: '2026-12-10T08:30' });
  fake.calls.length = 0;
  const second = await tool('add_entry', { text: 'second', at: '2026-12-10T08:30' });
  assert.equal(second.isError, undefined);
  assert.equal(fake.calls.filter((c) => c === 'eval').length, 1);
  assert.deepEqual(
    entriesOf(await tool('read_entries', { from: '2026-12-10', to: '2026-12-10' })).map(
      (e) => [e.text, e.time]
    ),
    [
      ['first', '8:30 am'],
      ['second', '8:30 am'],
    ]
  );
});

test('impossible dates are refused, never rolled into the next month', async () => {
  for (const at of ['2026-02-30T10:00Z', '2026-02-30T10:00', '2026-12-10T24:00Z']) {
    const r = await tool('add_entry', { text: 'when?', at });
    assert.equal(r.isError, true, at);
  }
  assert.deepEqual(await store.allEntries(), []);
});

test('the last calendar day is a valid range end', async () => {
  await tool('add_entry', { text: 'today' });
  const read = await tool('read_entries', { from: '2026-12-01', to: '9999-12-31' });
  assert.deepEqual(
    entriesOf(read).map((e) => e.text),
    ['today']
  );
  const days = await tool('list_days', { to: '9999-12-31' });
  assert.equal(days.isError, undefined);
});

// --- the 30-day read window ----------------------------------------------------

const DAY_MS = 86_400_000;

/** An entry stored straight into the diary at `ms`, sealed as the link seals one. */
async function storeEntry(ms: number, text: string, key = diary.key): Promise<string> {
  const id = newEntryId();
  const plain = JSON.stringify({ v: 1, text, at: isoIn(ms, TZ), via: 'instinct' });
  assert.equal(
    await store.addEntry(id, ms, await seal(key, plain, entryAad(id))),
    'added'
  );
  return id;
}

test('the read tools return only entries from the last 30 days', async () => {
  // 31 days ago is 2026-11-10 in TZ, 29 days ago 2026-11-12.
  const oldId = await storeEntry(NOW - 31 * DAY_MS, 'a heron, and the old gate');
  await storeEntry(NOW - 29 * DAY_MS, 'a heron again');

  const read = await tool('read_entries', { from: '2026-11-01', to: '2026-12-11' });
  assert.deepEqual(
    entriesOf(read).map((e) => e.text),
    ['a heron again']
  );
  assert.match(read.content[0].text, /can only read the last 30 days; nothing older/);

  const older = await tool('read_entries', { from: '2026-11-01', to: '2026-11-10' });
  assert.equal(older.isError, undefined);
  assert.deepEqual(entriesOf(older), []);
  assert.match(older.content[0].text, /can only read the last 30 days/);

  for (const args of [{}, { from: '2026-11-01' }]) {
    const days = await tool('list_days', args);
    assert.deepEqual(days.structuredContent?.days, [{ day: '2026-11-12', entries: 1 }]);
  }
  const olderDays = await tool('list_days', { to: '2026-11-10' });
  assert.equal(olderDays.isError, undefined);
  assert.deepEqual(olderDays.structuredContent?.days, []);
  assert.match(olderDays.content[0].text, /can only read the last 30 days/);

  assert.deepEqual(
    entriesOf(await tool('search_entries', { query: 'heron' })).map((e) => e.text),
    ['a heron again']
  );
  assert.deepEqual(entriesOf(await tool('search_entries', { query: 'gate' })), []);

  // An old id answers exactly as an id that never existed.
  const unknownId = 'Q'.repeat(16);
  const unknown = await tool('delete_entry', { id: unknownId });
  const refused = await tool('delete_entry', { id: oldId });
  assert.equal(refused.isError, true);
  assert.equal(
    refused.content[0].text.replace(oldId, '<id>'),
    unknown.content[0].text.replace(unknownId, '<id>')
  );
  assert.ok((await store.allEntries()).some((e) => e.id === oldId));
});

test('search never opens an entry older than 30 days', async () => {
  // Sealed under another key: opening it would report it undecryptable.
  const other = await importDataKey(newDataKeyBytes());
  await storeEntry(NOW - 31 * DAY_MS, 'fine', other);
  await storeEntry(NOW - DAY_MS, 'fine');
  const found = await tool('search_entries', { query: 'fine' });
  assert.equal(entriesOf(found).length, 1);
  assert.doesNotMatch(found.content[0].text, /could not be decrypted/);
});

test('add_entry may date an entry long ago; the link then cannot read it back', async () => {
  const at = isoIn(NOW - 60 * DAY_MS, TZ).slice(0, 16);
  const added = await tool('add_entry', { text: 'the old flat on the hill', at });
  assert.equal(added.isError, undefined, added.content[0].text);
  assert.match(added.content[0].text, /older than 30 days/);
  assert.equal((await store.allEntries()).length, 1);
  const read = await tool('read_entries', { from: '2026-10-01', to: '2026-12-11' });
  assert.deepEqual(entriesOf(read), []);
  assert.deepEqual(entriesOf(await tool('search_entries', { query: 'flat' })), []);
});

test('the instructions and tool descriptions state the window and the expiry', async () => {
  const init = await rpc('initialize', { protocolVersion: '2025-11-25' });
  assert.match(init.json.result.instructions, /last 30 days/);
  assert.match(init.json.result.instructions, /90 days/);
  const { tools } = (await rpc('tools/list')).json.result as {
    tools: { name: string; description: string }[];
  };
  for (const t of tools) assert.match(t.description, /30 days/, t.name);
});

test('a read stops at its size budget and says there is more', async () => {
  for (let i = 0; i < 15; i++) {
    await tool('add_entry', {
      text: `${String(i).padStart(2, '0')}${'w'.repeat(19_990)}`,
      at: `2026-12-10T${String(i + 5).padStart(2, '0')}:00`,
    });
  }
  const read = await tool('read_entries', { from: '2026-12-10', to: '2026-12-10' });
  const shown = entriesOf(read);
  assert.ok(shown.length >= 1 && shown.length < 15, String(shown.length));
  assert.equal(read.structuredContent?.more, true);
  assert.match(read.content[0].text, /There are more in this range/);
  const found = await tool('search_entries', { query: 'www', limit: 100 });
  assert.ok(entriesOf(found).length < 15);
  assert.match(found.content[0].text, /More entries match/);
});

// --- who may call ---------------------------------------------------------------

test('every bad token is the same 404, with no store reads beyond the lookup', async () => {
  const [id, secret] = diary.token.split('.');
  const wrongSecret = `${id}.${'A'.repeat(43)}`;
  const unknownId = `${'B'.repeat(16)}.${secret}`;
  const bodies = new Set<string>();

  for (const token of ['nope', `${id}.${secret}x`, wrongSecret, unknownId]) {
    fake.calls.length = 0;
    const r = await rpc('tools/list', undefined, { token });
    assert.equal(r.status, 404, token);
    bodies.add(r.body);
    assert.ok(
      fake.calls.every((c) => c === 'hget'),
      fake.calls.join()
    );
    assert.ok(fake.calls.length <= 1);
    assert.ok(!r.body.includes(secret));
  }
  assert.deepEqual([...bodies], [JSON.stringify({ error: 'not found' })]);

  assert.equal(await store.removeAgent(id), true);
  const off = await rpc('tools/list');
  assert.equal(off.status, 404);
  assert.equal(off.body, JSON.stringify({ error: 'not found' }));

  const get = await send({ method: 'GET', token: wrongSecret });
  assert.equal(get.status, 404);
});

test('a valid link records its use', async () => {
  await rpc('tools/list');
  const [agent] = await store.listAgents();
  assert.equal(agent.used, NOW);
});

/** What an expired link answers, in both forms. */
const EXPIRED =
  /^This diary link expired after 90 days unused\. Ask the owner to connect you again\b/;

test('a link unused for 90 days answers 410 once, then is gone', async () => {
  // Connected a day before NOW and never used.
  mock.timers.setTime(NOW + 89 * DAY_MS + 1);
  const r = await rpc('tools/list');
  assert.equal(r.status, 410);
  assert.equal(r.res.headers.get('cache-control'), 'no-store');
  assert.equal(r.json.jsonrpc, '2.0');
  assert.equal(r.json.id, null);
  assert.equal(r.json.error.code, -32001);
  assert.match(r.json.error.message, EXPIRED);
  assert.equal(await store.getAgent(diary.id), null);
  assert.equal((await rpc('tools/list')).status, 404);
});

test('GET on an expired link says so in plain text', async () => {
  mock.timers.setTime(NOW + 89 * DAY_MS + 1);
  const get = await send({ method: 'GET' });
  assert.equal(get.status, 410);
  assert.equal(get.res.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.match(get.body, EXPIRED);
  assert.equal(await store.getAgent(diary.id), null);
});

test('a wrong secret on an expired link is the same 404 and removes nothing', async () => {
  mock.timers.setTime(NOW + 200 * DAY_MS);
  const wrong = await rpc('tools/list', undefined, {
    token: `${diary.id}.${'A'.repeat(43)}`,
  });
  assert.equal(wrong.status, 404);
  assert.equal(wrong.body, JSON.stringify({ error: 'not found' }));
  assert.ok(await store.getAgent(diary.id));
});

test('a link used 89 days ago works, and each use slides its expiry', async () => {
  await store.touchAgent(diary.id, NOW);
  mock.timers.setTime(NOW + 89 * DAY_MS);
  assert.equal((await rpc('tools/list')).status, 200);
  const [agent] = await store.listAgents();
  assert.equal(agent.used, NOW + 89 * DAY_MS);
  mock.timers.setTime(NOW + 178 * DAY_MS);
  assert.equal((await rpc('tools/list')).status, 200);
});

test('a kept link counts its 90 days from when it was kept', async () => {
  assert.equal(await store.keepAgent(diary.id, NOW + 80 * DAY_MS), true);
  mock.timers.setTime(NOW + 169 * DAY_MS);
  assert.equal((await rpc('tools/list')).status, 200);
  const [agent] = await store.listAgents();
  assert.equal(agent.kept, NOW + 80 * DAY_MS);
});

test('host, origin, content type and size', async () => {
  const offHost = await rpc('tools/list', undefined, { host: 'example.com' });
  assert.equal(offHost.status, 404);

  const foreign = await rpc('tools/list', undefined, { origin: 'https://evil.example' });
  assert.equal(foreign.status, 403);
  const own = await rpc('tools/list', undefined, { origin: ORIGIN });
  assert.equal(own.status, 200);

  const form = await send({ raw: '{}', contentType: 'text/plain' });
  assert.equal(form.status, 415);

  fake.calls.length = 0;
  const huge = await send({ raw: '{}', length: String(DIARY_AGENT_BODY_MAX + 1) });
  assert.equal(huge.status, 413);
  assert.deepEqual(fake.calls, []);

  // A chunked body (no length) is read and measured instead.
  const chunked = await send({
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    length: null,
  });
  assert.equal(chunked.status, 200);
  const tooLong = await send({
    raw: JSON.stringify({ pad: 'x'.repeat(DIARY_AGENT_BODY_MAX) }),
    length: null,
  });
  assert.equal(tooLong.status, 413);
});

test('rate limits: per IP before the lookup, per agent, adds and deletes', async () => {
  limiter.answer = (prefix) => ({ success: prefix !== 'diary-agent-ip' });
  const ip = await rpc('tools/list');
  assert.equal(ip.status, 429);
  assert.deepEqual(fake.calls, []);

  limiter.answer = (prefix) => ({ success: prefix !== 'diary-agent' });
  assert.equal((await rpc('tools/list')).status, 429);

  resetLimiter();
  const { id } = (await tool('add_entry', { text: 'keep me' }))
    .structuredContent as Entry;

  limiter.answer = (prefix) => ({ success: prefix !== 'diary-agent-add' });
  const add = await tool('add_entry', { text: 'one too many' });
  assert.equal(add.isError, true);

  limiter.answer = (prefix) => ({ success: prefix !== 'diary-agent-delete' });
  const del = await tool('delete_entry', { id });
  assert.equal(del.isError, true);
  assert.equal((await store.allEntries()).length, 1);

  limiter.answer = (prefix) =>
    prefix === 'diary-agent-delete'
      ? { success: true, reason: 'timeout' }
      : { success: true };
  const timedOut = await rpc('tools/call', { name: 'delete_entry', arguments: { id } });
  assert.equal(timedOut.status, 503);
  assert.equal((await store.allEntries()).length, 1);
});

// --- GET and the bearer endpoint -----------------------------------------------

test('GET answers plain-text instructions; an event stream is 405', async () => {
  const get = await send({ method: 'GET' });
  assert.equal(get.status, 200);
  assert.equal(get.res.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(get.res.headers.get('cache-control'), 'no-store');
  assert.match(get.body, /tools\/call/);
  assert.match(get.body, /curl/);
  assert.ok(!get.body.includes(diary.token.split('.')[1]));

  const sse = await send({ method: 'GET', headers: { accept: 'text/event-stream' } });
  assert.equal(sse.status, 405);
});

test('the token works as a bearer header on /api/diary/mcp', async () => {
  const added = await send({
    bearer: true,
    body: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'add_entry', arguments: { text: 'via header' } },
    },
  });
  assert.equal(added.status, 200, added.body);
  assert.equal(added.json.result.isError, undefined);

  const get = await send({ bearer: true, method: 'GET' });
  assert.equal(get.status, 200);
  assert.match(get.body, /Authorization: Bearer/i);

  const missing = await headerRoute.POST(
    new NextRequest(`${ORIGIN}/api/diary/mcp`, {
      method: 'POST',
      headers: { host: HOST, 'content-type': 'application/json', 'content-length': '2' },
      body: '{}',
    })
  );
  assert.equal(missing.status, 404);
  const wrong = await send({
    bearer: true,
    token: `${diary.id}.${'A'.repeat(43)}`,
    body: {},
  });
  assert.equal(wrong.status, 404);
});
