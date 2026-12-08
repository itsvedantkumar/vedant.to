/**
 * The WebAuthn store's Redis scripts and transaction, run against a real
 * redis-server. The Lua cannot be faked honestly: what these tests pin is how
 * Redis executes it.
 *
 * The real @upstash/redis client talks HTTP, so a small bridge below speaks
 * Upstash's REST shape (single command, /pipeline, /multi-exec, base64
 * response encoding) and forwards each request to redis-server over RESP. A
 * /multi-exec request runs inside MULTI/EXEC on one connection, as on Upstash.
 * The bridge can hold or fail a request, which is how the interleavings and the
 * partial failure below are forced deterministically.
 */
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type * as Store from '@/lib/webauthn/store';
import type { StoredCredential } from '@/lib/webauthn/store';

type Reply = string | number | null | { error: string } | Reply[];

const isError = (r: Reply): r is { error: string } =>
  typeof r === 'object' && r !== null && !Array.isArray(r);

/** One RESP2 reply starting at `at`, or null when the buffer holds only part of it. */
function parseReply(buf: Buffer, at: number): [Reply, number] | null {
  const eol = buf.indexOf('\r\n', at);
  if (eol === -1) return null;
  const head = buf.toString('utf8', at + 1, eol);
  const next = eol + 2;
  switch (String.fromCharCode(buf[at])) {
    case '+':
      return [head, next];
    case '-':
      return [{ error: head }, next];
    case ':':
      return [Number(head), next];
    case '$': {
      const len = Number(head);
      if (len === -1) return [null, next];
      if (buf.length < next + len + 2) return null;
      return [buf.toString('utf8', next, next + len), next + len + 2];
    }
    case '*': {
      const n = Number(head);
      if (n === -1) return [null, next];
      const items: Reply[] = [];
      let pos = next;
      for (let i = 0; i < n; i++) {
        const item = parseReply(buf, pos);
        if (!item) return null;
        items.push(item[0]);
        pos = item[1];
      }
      return [items, pos];
    }
  }
  throw new Error(`unsupported RESP type ${String.fromCharCode(buf[at])}`);
}

type Connection = { send(args: string[]): Promise<Reply>; close(): void };

async function connect(port: number): Promise<Connection> {
  const socket = net.createConnection(port, '127.0.0.1');
  await once(socket, 'connect');
  const waiting: { resolve(r: Reply): void; reject(e: Error): void }[] = [];
  let buf = Buffer.alloc(0);
  socket.on('data', (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    for (let parsed = parseReply(buf, 0); parsed; parsed = parseReply(buf, 0)) {
      buf = buf.subarray(parsed[1]);
      waiting.shift()?.resolve(parsed[0]);
    }
  });
  socket.on('error', (err) => waiting.splice(0).forEach((w) => w.reject(err)));
  return {
    send(args) {
      const { promise, resolve, reject } = Promise.withResolvers<Reply>();
      waiting.push({ resolve, reject });
      socket.write(
        `*${args.length}\r\n` +
          args.map((a) => `$${Buffer.byteLength(a)}\r\n${a}\r\n`).join('')
      );
      return promise;
    },
    close: () => socket.end(),
  };
}

const toBase64 = (r: Reply): Reply =>
  typeof r === 'string' && r !== 'OK'
    ? Buffer.from(r).toString('base64')
    : Array.isArray(r)
      ? r.map(toBase64)
      : r;

/** Sees each request's commands before they run; 'fail' answers 500 and runs nothing. */
type Gate = (commands: string[][]) => Promise<'fail' | void>;

type Bridge = { server: http.Server; state: { gate: Gate | null } };

function startBridge(redisPort: number): Bridge {
  const state: { gate: Gate | null } = { gate: null };
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body: unknown[] = JSON.parse(Buffer.concat(chunks).toString());
    const single = req.url === '/';
    const commands = (single ? [body] : (body as unknown[][])).map((c) =>
      (c as unknown[]).map(String)
    );
    const encode = req.headers['upstash-encoding'] === 'base64';
    const wrap = (r: Reply) =>
      isError(r) ? { error: r.error } : { result: encode ? toBase64(r) : r };
    const reply = (status: number, payload: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };

    if (state.gate && (await state.gate(commands)) === 'fail') {
      return reply(500, { error: 'injected failure' });
    }
    const conn = await connect(redisPort);
    try {
      if (req.url === '/multi-exec') {
        await conn.send(['MULTI']);
        for (const c of commands) await conn.send(c);
        const results = await conn.send(['EXEC']);
        if (!Array.isArray(results)) return reply(400, wrap(results));
        return reply(200, results.map(wrap));
      }
      const results: Reply[] = [];
      for (const c of commands) results.push(await conn.send(c));
      return reply(200, single ? wrap(results[0]) : results.map(wrap));
    } finally {
      conn.close();
    }
  });
  return { server, state };
}

async function freePort(): Promise<number> {
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as net.AddressInfo;
  probe.close();
  await once(probe, 'close');
  return port;
}

const isSet = (c: string[], key: string) => c[0].toLowerCase() === 'set' && c[1] === key;

const credential = (id: string): StoredCredential => ({
  id,
  publicKey: `pk-${id}`,
  counter: 0,
  transports: [],
  deviceType: 'singleDevice',
  backedUp: false,
  label: id,
  createdAt: 1,
  lastUsedAt: null,
});

const redisMissing = spawnSync('redis-server', ['--version']).error !== undefined;

describe(
  'WebAuthn store against redis-server',
  {
    skip: redisMissing
      ? 'redis-server is not installed (brew install redis): Redis script tests did not run'
      : false,
  },
  () => {
    let dir: string;
    let redisProcess: ChildProcess;
    let raw: Connection;
    let bridge: Bridge;
    let store: typeof Store;

    before(async () => {
      dir = mkdtempSync(join(tmpdir(), 'redis-cas-'));
      const redisPort = await freePort();
      redisProcess = spawn(
        'redis-server',
        [
          '--port',
          String(redisPort),
          '--bind',
          '127.0.0.1',
          '--save',
          '',
          '--appendonly',
          'no',
          '--dir',
          dir,
        ],
        { stdio: 'ignore' }
      );
      // redis-server takes a moment to accept connections and offers nothing
      // to await, so poll for it.
      for (let attempt = 0; ; attempt++) {
        try {
          raw = await connect(redisPort);
          break;
        } catch (err) {
          if (attempt === 50) throw err;
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      assert.equal(await raw.send(['PING']), 'PONG');

      bridge = startBridge(redisPort);
      bridge.server.listen(0, '127.0.0.1');
      await once(bridge.server, 'listening');
      const { port } = bridge.server.address() as net.AddressInfo;
      // Dynamic import: lib/redis.ts builds its client from these variables at
      // import time, and the bridge's port is only known now.
      process.env.UPSTASH_REDIS_REST_URL = `http://127.0.0.1:${port}`;
      process.env.UPSTASH_REDIS_REST_TOKEN = 'local-test';
      store = await import('@/lib/webauthn/store');
    });

    after(async () => {
      raw?.close();
      bridge?.server.close();
      if (redisProcess) {
        redisProcess.kill();
        await once(redisProcess, 'exit');
      }
      rmSync(dir, { recursive: true, force: true });
    });

    beforeEach(async () => {
      bridge.state.gate = null;
      await raw.send(['FLUSHALL']);
    });

    const keysOf = (id: string) => [
      `ks:wa:cred:${id}`,
      `ks:wa:ctr:${id}`,
      `ks:wa:susp:${id}`,
    ];

    describe('removeCredential', () => {
      test('an id not in the set is missing, and nothing changes', async () => {
        await store.saveCredential(credential('a'));
        assert.equal(await store.removeCredential('z', true), 'missing');
        assert.equal(await store.countCredentials(), 1);
      });

      test('the last credential is refused without allowLast, and kept whole', async () => {
        await store.saveCredential(credential('a'));
        assert.equal(await store.removeCredential('a', false), 'last');
        assert.equal(await store.countCredentials(), 1);
        assert.equal((await store.getCredential('a'))?.publicKey, 'pk-a');
      });

      test('the last credential goes with allowLast, with every key it owns', async () => {
        await store.saveCredential(credential('a'));
        await store.suspendCredential('a');
        assert.equal(await store.removeCredential('a', true), 'removed');
        assert.equal(await store.countCredentials(), 0);
        assert.equal(await raw.send(['EXISTS', ...keysOf('a')]), 0);
      });

      test('one of several goes without allowLast; the others stay', async () => {
        await store.saveCredential(credential('a'));
        await store.saveCredential(credential('b'));
        await store.suspendCredential('a');
        assert.equal(await store.removeCredential('a', false), 'removed');
        assert.deepEqual(await raw.send(['SMEMBERS', 'ks:wa:creds']), ['b']);
        assert.equal(await raw.send(['EXISTS', ...keysOf('a')]), 0);
        assert.equal((await store.getCredential('b'))?.publicKey, 'pk-b');
      });

      test('a refused removal never empties the set, even for a moment', async () => {
        // Enrollment treats an empty set as "no passkeys yet" and opens the
        // bootstrap path, so a reader must never see 0 while the last
        // credential is merely being refused.
        await store.saveCredential(credential('a'));
        const removals: Promise<string>[] = [];
        const reads: Promise<number>[] = [];
        for (let i = 0; i < 200; i++) {
          if (i % 8 === 0) removals.push(store.removeCredential('a', false));
          reads.push(store.countCredentials());
          if (i % 20 === 19) await new Promise((r) => setImmediate(r));
        }
        const counts = await Promise.all(reads);
        assert.equal(counts.filter((n) => n === 0).length, 0, 'a read saw an empty set');
        assert.deepEqual(new Set(await Promise.all(removals)), new Set(['last']));
        assert.equal(await store.countCredentials(), 1);
      });

      test('a removal bumps the session epoch in the same script; a refusal does not', async () => {
        // Removing a passkey revokes every session. Done inside the script, a
        // removal can never land without its revocation.
        await store.saveCredential(credential('a'));
        assert.equal(await store.getSessionEpoch(), 0);
        assert.equal(await store.removeCredential('z', false), 'missing');
        assert.equal(await store.removeCredential('a', false), 'last');
        assert.equal(await store.getSessionEpoch(), 0);

        await store.saveCredential(credential('b'));
        assert.equal(await store.removeCredential('a', false), 'removed');
        assert.equal(await store.getSessionEpoch(), 1);
        assert.equal(await store.removeCredential('b', true), 'removed');
        assert.equal(await store.getSessionEpoch(), 2);
      });
    });

    test('revokeSessions bumps the epoch getSessionEpoch reads, starting from 0', async () => {
      assert.equal(await store.getSessionEpoch(), 0);
      await store.revokeSessions();
      await store.revokeSessions();
      assert.equal(await store.getSessionEpoch(), 2);
    });

    describe('bumpCounter', () => {
      test('the script follows counterAdvances for every row of its table', async () => {
        const rows: [number, number][] = [
          [5, 6],
          [0, 1],
          [41, 9000],
          [6, 5],
          [9000, 1],
          [5, 5],
          [0, 0],
          [7, 0],
        ];
        for (const [current, next] of rows) {
          await raw.send(['SET', 'ks:wa:ctr:t', String(current)]);
          const want = store.counterAdvances(current, next) ? 'ok' : 'regressed';
          assert.equal(
            await store.bumpCounter('t', next, 0),
            want,
            `${current} -> ${next}`
          );
        }
      });

      test('a replay at the same counter is refused', async () => {
        assert.equal(await store.bumpCounter('a', 1, 0), 'ok');
        assert.equal(await store.bumpCounter('a', 2, 0), 'ok');
        assert.equal(await store.bumpCounter('a', 2, 0), 'regressed');
      });

      test('an absent counter key starts from the seed', async () => {
        assert.equal(await store.bumpCounter('a', 3, 5), 'regressed');
        assert.equal(await store.bumpCounter('b', 6, 5), 'ok');
      });

      test('of 25 concurrent assertions at the same counter, one wins', async () => {
        await store.bumpCounter('a', 5, 0);
        const results = await Promise.all(
          Array.from({ length: 25 }, () => store.bumpCounter('a', 6, 0))
        );
        assert.equal(results.filter((r) => r === 'ok').length, 1);
        assert.equal(results.filter((r) => r === 'regressed').length, 24);
      });
    });

    test('a suspension survives a metadata write that read the record before it', async () => {
      // The verify route's success path reads the credential, then writes
      // lastUsedAt; a concurrent clone check can suspend in between.
      await store.saveCredential(credential('a'));
      const held = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      bridge.state.gate = async (commands) => {
        if (!commands.some((c) => isSet(c, 'ks:wa:cred:a'))) return;
        bridge.state.gate = null;
        held.resolve();
        await released.promise;
      };

      const metadataWrite = store.updateCredential('a', { lastUsedAt: 42 });
      await held.promise;
      await store.suspendCredential('a');
      released.resolve();
      await metadataWrite;

      const cred = await store.getCredential('a');
      assert.equal(cred?.lastUsedAt, 42);
      assert.equal(cred?.suspended, true);
    });

    describe('saveCredential', () => {
      test('writes the record, counter and index, and clears an old suspension', async () => {
        await raw.send(['SET', 'ks:wa:susp:a', 'true']);
        await store.saveCredential({ ...credential('a'), counter: 7 });
        assert.equal(await raw.send(['SISMEMBER', 'ks:wa:creds', 'a']), 1);
        assert.equal(await raw.send(['GET', 'ks:wa:ctr:a']), '7');
        assert.equal(await raw.send(['EXISTS', 'ks:wa:susp:a']), 0);
        assert.equal((await store.getCredential('a'))?.suspended, undefined);
      });

      test('a failure part-way leaves no record that the index does not list', async () => {
        // verify trusts the record alone, so a record outside the index is a
        // login credential the UI cannot show, count or delete.
        bridge.state.gate = async (commands) =>
          commands.some((c) => isSet(c, 'ks:wa:ctr:a')) ? 'fail' : undefined;
        await assert.rejects(store.saveCredential(credential('a')));
        assert.equal(await raw.send(['EXISTS', 'ks:wa:cred:a']), 0);
        assert.equal(await raw.send(['SISMEMBER', 'ks:wa:creds', 'a']), 0);
      });
    });
  }
);
