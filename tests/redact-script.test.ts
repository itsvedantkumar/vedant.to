// Covers scripts/redact.mjs and scripts/redact-keygen.mjs. The first turns
// words on stdin into a sealed line; the second makes the key pair and changes
// the password. Neither may leak what it was given, and the second must not
// print a key nobody can open, because its output replaces the only copy.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generateRecoveryKeyPair } from '@/lib/diary/crypto.mjs';
import { parseWrappedKey, unwrapRedactKey, wrapRedactKey } from '@/lib/redact';
import { LINE_PATTERN, openLine, sealLine } from '@/lib/redact-line.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

function run(
  script: string,
  {
    args = [],
    input = '',
    env = {},
    root = ROOT,
  }: {
    args?: string[];
    input?: string;
    env?: Record<string, string>;
    root?: string;
  } = {}
) {
  return spawnSync(process.execPath, [join(root, 'scripts', script), ...args], {
    encoding: 'utf8',
    input,
    env: { ...process.env, ...env },
  });
}

test('words on stdin come out as one sealed line', () => {
  const res = run('redact.mjs', { input: 'two words\n\nand a paragraph\n' });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout.replace(/\n$/, ''), LINE_PATTERN);
  assert.doesNotMatch(res.stdout + res.stderr, /words|paragraph/);
});

test('empty input and any argument are refused with the usage', () => {
  const empty = run('redact.mjs', { input: ' \n' });
  const argument = run('redact.mjs', { args: ['SECRET-MARKER'], input: 'words' });
  for (const res of [empty, argument]) {
    assert.equal(res.status, 1);
    assert.equal(res.stdout, '');
    assert.match(res.stderr, /usage: node scripts\/redact\.mjs < words\.txt/);
    assert.doesNotMatch(res.stderr, /SECRET-MARKER/);
  }
});

/** A copy of the key script and what it imports, so no test writes to lib/. */
function checkout(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'redact-keygen-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['scripts', 'lib/diary'])
    mkdirSync(join(root, dir), { recursive: true });
  for (const file of [
    'scripts/redact-keygen.mjs',
    'lib/redact.ts',
    'lib/diary/crypto.mjs',
  ])
    cpSync(join(ROOT, file), join(root, file));
  cpSync(join(ROOT, 'package.json'), join(root, 'package.json'));
  symlinkSync(join(ROOT, 'node_modules'), join(root, 'node_modules'));
  return root;
}

test('a new key pair opens what its public half seals, and is not replaced by accident', async (t) => {
  const root = checkout(t);
  const env = { REDACT_PASSWORD: 'misery loves tests' };
  assert.equal(run('redact-keygen.mjs', { root }).status, 1, 'needs a password');

  const made = run('redact-keygen.mjs', { root, env });
  assert.equal(made.status, 0, made.stderr);
  const publicModule = join(root, 'lib/redact-public-key.mjs');
  const { REDACT_PUBLIC_KEY } = await import(pathToFileURL(publicModule).href);
  assert.deepEqual(Object.keys(REDACT_PUBLIC_KEY).sort(), ['crv', 'kty', 'x', 'y']);
  const key = await unwrapRedactKey(parseWrappedKey(made.stdout)!, env.REDACT_PASSWORD);
  assert.equal(await openLine(key!, await sealLine('hello', REDACT_PUBLIC_KEY)), 'hello');

  const before = readFileSync(publicModule, 'utf8');
  const again = run('redact-keygen.mjs', { root, env });
  assert.equal(again.status, 1);
  assert.equal(again.stdout, '');
  assert.equal(readFileSync(publicModule, 'utf8'), before);

  assert.equal(run('redact-keygen.mjs', { root, env, args: ['--force'] }).status, 0);
  assert.notEqual(readFileSync(publicModule, 'utf8'), before);
});

test('--rewrap moves the same key to a new password', async () => {
  const { privateJwk } = await generateRecoveryKeyPair();
  const env = {
    REDACT_KEY: JSON.stringify(await wrapRedactKey(privateJwk, 'old password')),
    REDACT_PASSWORD: 'old password',
    REDACT_NEW_PASSWORD: 'new password',
  };
  const res = run('redact-keygen.mjs', { args: ['--rewrap'], env });
  assert.equal(res.status, 0, res.stderr);
  const moved = parseWrappedKey(res.stdout)!;
  assert.deepEqual(await unwrapRedactKey(moved, 'new password'), privateJwk);
  assert.equal(await unwrapRedactKey(moved, 'old password'), null);

  for (const broken of [
    { REDACT_PASSWORD: 'not the password' },
    { REDACT_NEW_PASSWORD: '' },
    { REDACT_KEY: 'SECRET-MARKER' },
  ]) {
    const refused = run('redact-keygen.mjs', {
      args: ['--rewrap'],
      env: { ...env, ...broken },
    });
    assert.equal(refused.status, 1);
    assert.equal(refused.stdout, '');
    assert.doesNotMatch(refused.stderr, /SECRET-MARKER/);
  }
});
