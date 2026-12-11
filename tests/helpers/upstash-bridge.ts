/**
 * A real redis-server behind an Upstash-shaped REST bridge, for tests that
 * must run Lua the way Redis does (tests/integration/*) and for the diary's
 * browser test (tests/e2e/diary.test.ts).
 *
 * The real @upstash/redis client talks HTTP, so the bridge speaks Upstash's
 * REST shape (single command, /pipeline, /multi-exec, base64 response
 * encoding) and forwards each request to redis-server over RESP. A
 * /multi-exec request runs inside MULTI/EXEC on one connection, as on Upstash.
 * The bridge can hold or fail a request, which is how interleavings and
 * partial failures are forced deterministically.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export type Reply = string | number | null | { error: string } | Reply[];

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

export type Connection = { send(args: string[]): Promise<Reply>; close(): void };

export async function connect(port: number): Promise<Connection> {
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
export type Gate = (commands: string[][]) => Promise<'fail' | void>;

export type Bridge = { server: http.Server; state: { gate: Gate | null } };

export function startBridge(redisPort: number): Bridge {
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

export async function freePort(): Promise<number> {
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as net.AddressInfo;
  probe.close();
  await once(probe, 'close');
  return port;
}

export const redisMissing = spawnSync('redis-server', ['--version']).error !== undefined;

export type LocalUpstash = {
  /** Direct RESP connection, for reading raw values and FLUSHALL. */
  raw: Connection;
  bridge: Bridge;
  /** UPSTASH_REDIS_REST_URL for the bridge. */
  url: string;
  stop(): Promise<void>;
};

/** A throwaway redis-server (no persistence) and a bridge in front of it. */
export async function startLocalUpstash(): Promise<LocalUpstash> {
  const dir = mkdtempSync(join(tmpdir(), 'local-upstash-'));
  const redisPort = await freePort();
  const redisProcess: ChildProcess = spawn(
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
  // redis-server takes a moment to accept connections and offers nothing to
  // await, so poll for it.
  let raw: Connection;
  for (let attempt = 0; ; attempt++) {
    try {
      raw = await connect(redisPort);
      break;
    } catch (err) {
      if (attempt === 50) throw err;
      await sleep(100);
    }
  }
  if ((await raw.send(['PING'])) !== 'PONG') throw new Error('redis-server did not PONG');

  const bridge = startBridge(redisPort);
  bridge.server.listen(0, '127.0.0.1');
  await once(bridge.server, 'listening');
  const { port } = bridge.server.address() as net.AddressInfo;

  return {
    raw,
    bridge,
    url: `http://127.0.0.1:${port}`,
    async stop() {
      raw.close();
      bridge.server.close();
      redisProcess.kill();
      await once(redisProcess, 'exit');
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
