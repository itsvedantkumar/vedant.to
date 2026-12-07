// Test-only module hooks, registered in-thread by tests/setup.mjs. Next.js
// resolves these at build time; `node --test` needs them spelled out:
//
// - "@/x" (the tsconfig path alias) and extensionless relative imports resolve
//   to x.ts, else x.tsx;
// - next/server, next/link, ... resolve to their .js files (no "exports" map);
// - .tsx files are compiled with the TypeScript compiler, since type stripping
//   does not handle JSX;
// - stub() swaps a module for a fake under tests/fakes/ for every importer.
import { registerHooks } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import ts from 'typescript';

const repoRoot = new URL('../', import.meta.url);
const NEXT_FILE =
  /^next\/(server|link|image|navigation|headers|og|experimental\/testing\/server)$/;

/** Resolved URL of a real module -> URL of the fake that replaces it. */
const stubs = new Map();

function withExtension(url) {
  if (/\.(c|m)?(j|t)sx?$|\.json$/.test(url.pathname)) return url.href;
  const tsFile = new URL(`${url.href}.ts`);
  return existsSync(tsFile) ? tsFile.href : `${url.href}.tsx`;
}

function rewrite(specifier, parentURL) {
  if (specifier.startsWith('@/'))
    return withExtension(new URL(specifier.slice(2), repoRoot));
  if (NEXT_FILE.test(specifier)) return `${specifier}.js`;
  if (
    specifier.startsWith('.') &&
    parentURL?.startsWith(repoRoot.href) &&
    !parentURL.includes('/node_modules/')
  ) {
    return withExtension(new URL(specifier, parentURL));
  }
  return specifier;
}

/**
 * Replace `specifier` with `fake` for every importer except the fake itself,
 * which can wrap the real module. Call before importing the code under test.
 */
export function stub(specifier, fake) {
  stubs.set(import.meta.resolve(specifier), import.meta.resolve(fake));
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(rewrite(specifier, context.parentURL), context);
    const fake = stubs.get(resolved.url);
    return fake && context.parentURL !== fake
      ? { url: fake, shortCircuit: true }
      : resolved;
  },
  load(url, context, nextLoad) {
    if (!url.endsWith('.tsx')) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), 'utf8'), {
      compilerOptions: {
        jsx: ts.JsxEmit.ReactJSX,
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
      },
      fileName: url,
    });
    return { format: 'module', source: outputText, shortCircuit: true };
  },
});
