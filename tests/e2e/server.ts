// The production build under `next start`, and a browser to drive it, shared
// by the browser tests (tests/e2e/*.test.ts). Throwaway secrets only.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium as playwright, type Browser } from 'playwright-core';

export function freePort(): Promise<number> {
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  const probe = createServer();
  probe.once('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const address = probe.address();
    probe.close(() =>
      typeof address === 'object' && address
        ? resolve(address.port)
        : reject(new Error('no port'))
    );
  });
  return promise;
}

export type Server = {
  base: string;
  port: number;
  /** What `next start` wrote to stderr; print it when a test fails. */
  stderr(): string;
  stop(): void;
};

/**
 * `next start` on localhost, as a Vercel build runs it (NOW_BUILDER makes
 * Next trust the Host header the way it does there, so a routing bug that
 * shows up only in the Vercel build shows up here too). `env` is merged over
 * the process environment; an `undefined` value removes the variable.
 */
export async function startServer(
  port: number,
  env: Record<string, string | undefined> = {}
): Promise<Server> {
  const root = process.cwd();
  const base = `http://localhost:${port}`;
  let exited: string | null = null;
  let stderr = '';
  const merged: Record<string, string | undefined> = {
    ...process.env,
    NODE_ENV: 'production',
    NOW_BUILDER: '1',
    KEYSTATIC_SESSION_SECRET: randomBytes(32).toString('hex'),
    KEYSTATIC_GITHUB_CLIENT_ID: 'e2e',
    KEYSTATIC_GITHUB_CLIENT_SECRET: 'e2e',
    KEYSTATIC_SECRET: randomBytes(32).toString('hex'),
    ...env,
  };
  for (const [k, v] of Object.entries(merged)) if (v === undefined) delete merged[k];
  const server: ChildProcess = spawn(
    process.execPath,
    [
      join(root, 'node_modules/next/dist/bin/next'),
      'start',
      '-H',
      'localhost',
      '-p',
      String(port),
    ],
    { cwd: root, env: merged as NodeJS.ProcessEnv, stdio: ['ignore', 'ignore', 'pipe'] }
  );
  server.stderr?.on('data', (chunk) => (stderr += chunk));
  server.once('exit', (code, signal) => (exited = `exited with ${signal ?? code}`));

  // A real server process: no event says it is ready, so poll it.
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (exited) throw new Error(`next start ${exited}:\n${stderr}`);
    try {
      const res = await fetch(`${base}/`);
      await res.body?.cancel();
      return { base, port, stderr: () => stderr, stop: () => server.kill('SIGTERM') };
    } catch {
      await sleep(250);
    }
  }
  server.kill('SIGTERM');
  throw new Error(`next start did not answer within 60 s:\n${stderr}`);
}

/**
 * Google Chrome locally; in the Vercel build, the Chromium @sparticuz/chromium
 * ships. Chrome resolves diary.localhost to the loopback by itself. `args`
 * are extra command-line switches (a fake camera, say).
 */
export async function launchBrowser(args: string[] = []): Promise<Browser> {
  if (!process.env.VERCEL) return playwright.launch({ channel: 'chrome', args });
  // Imported only in the Vercel build: loading it rewrites LD_LIBRARY_PATH and
  // HOME for the Amazon Linux build image, which a local run must not get.
  const { default: chromium } = await import('@sparticuz/chromium');
  return playwright.launch({
    args: [...chromium.args, ...args],
    executablePath: await chromium.executablePath(),
  });
}
