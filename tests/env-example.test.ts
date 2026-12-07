// .env.example is the only list of the variables a deployment needs. It must
// name every variable lib/env.ts reads, and every name in it must be read by
// something: the app, a script, a Worker, or Keystatic itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as envModule from '@/lib/env';

const root = fileURLToPath(new URL('..', import.meta.url));

// Set by Node or Vercel, never by an operator.
const PLATFORM: Record<string, true> = {
  NODE_ENV: true,
  VERCEL_ENV: true,
  VERCEL_URL: true,
};

const NAME = /^[A-Z][A-Z0-9_]*$/;

/** Every name assigned in .env.example, including commented-out examples. */
function exampleNames(): Set<string> {
  const text = readFileSync(join(root, '.env.example'), 'utf8');
  return new Set(
    [...text.matchAll(/^#?\s*([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1] as string)
  );
}

/** The names lib/env.ts reads, recorded by calling every accessor it exports. */
function namesReadByEnvModule(): Set<string> {
  const read = new Set<string>();
  const record = (key: string | symbol) => {
    if (typeof key === 'string' && NAME.test(key)) read.add(key);
  };
  const real = process.env;
  process.env = new Proxy(real, {
    get(target, key, receiver) {
      record(key);
      return Reflect.get(target, key, receiver);
    },
    has(target, key) {
      record(key);
      return Reflect.has(target, key);
    },
  });
  try {
    for (const value of Object.values(envModule)) {
      if (typeof value !== 'function' || value.length !== 0) continue;
      try {
        (value as () => unknown)();
      } catch {
        // A shape error still read the variable, which is all this records.
      }
    }
  } finally {
    process.env = real;
  }
  return read;
}

const CODE = /\.(?:[cm]?js|tsx?)$/;

function codeFiles(dir: string): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((e) => {
    const full = join(dir, e.name);
    if (e.isDirectory()) return codeFiles(full);
    return e.isFile() && CODE.test(e.name) ? [full] : [];
  });
}

/** Names read as `process.env.X`, `env.X`, or destructured from either. */
function namesReadByCode(): Set<string> {
  const files = [
    ...readdirSync(root)
      .filter((f) => CODE.test(f))
      .map((f) => join(root, f)),
    ...['app', 'components', 'lib', 'scripts', 'ops', 'legacy/worker'].flatMap((d) =>
      codeFiles(join(root, d))
    ),
    // Keystatic reads its own GitHub credentials and app slug.
    ...['core', 'next'].flatMap((p) =>
      codeFiles(join(root, 'node_modules', '@keystatic', p, 'dist'))
    ),
  ];
  const read = new Set<string>();
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(
      /\b(?:process\.)?env(?:\.([A-Z][A-Z0-9_]*)|\[\s*['"]([A-Z][A-Z0-9_]*)['"]\s*\])/g
    )) {
      read.add((m[1] ?? m[2]) as string);
    }
    for (const m of text.matchAll(/\{([^{}]*)\}\s*=\s*(?:process\.)?env\b/g)) {
      for (const part of (m[1] as string).split(',')) {
        const name = part.split(':')[0]?.trim() ?? '';
        if (NAME.test(name)) read.add(name);
      }
    }
  }
  return read;
}

test('.env.example lists every variable lib/env.ts reads', () => {
  const listed = exampleNames();
  const missing = [...namesReadByEnvModule()].filter(
    (n) => !PLATFORM[n] && !listed.has(n)
  );
  assert.deepEqual(missing.sort(), []);
});

test('every variable in .env.example is read somewhere', () => {
  const read = new Set([...namesReadByEnvModule(), ...namesReadByCode()]);
  const unread = [...exampleNames()].filter((n) => !read.has(n));
  assert.deepEqual(unread.sort(), []);
});
