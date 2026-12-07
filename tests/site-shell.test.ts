// Covers app/(site)/layout.tsx, the shell around every public page: keyboard
// users get a skip link to the main landmark before the nav.
//
// The layout is real JSX, which --experimental-strip-types cannot parse, so it
// is transpiled with the TypeScript compiler the way
// tests/redacted-reveal.test.ts loads components/redacted.tsx.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { readFileSync, writeFileSync, unlinkSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { register } from 'node:module';

// next/link has no "exports" entry that ESM accepts for the extensionless
// subpath; resolve it the way tests/renderers-table.test.ts does.
register(
  'data:text/javascript,' +
    encodeURIComponent(
      `export function resolve(specifier, context, nextResolve) {
         if (specifier === 'next/link') return nextResolve('next/link.js', context);
         return nextResolve(specifier, context);
       }`
    ),
  import.meta.url
);

const compiledPath = join(
  process.cwd(),
  `tests/.site-layout-compiled.${process.pid}.${Date.now()}.mjs`
);

function cleanup() {
  if (existsSync(compiledPath)) unlinkSync(compiledPath);
}
after(cleanup);

const { outputText } = ts.transpileModule(
  readFileSync(join(process.cwd(), 'app/(site)/layout.tsx'), 'utf-8'),
  {
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
    fileName: 'layout.tsx',
  }
);
writeFileSync(compiledPath, outputText, 'utf-8');
// Dynamic: the module is compiled at test time.
const { default: SiteLayout } = (await import(`file://${compiledPath}`)) as {
  default: (props: { children: React.ReactNode }) => React.ReactElement;
};
cleanup();

const html = renderToStaticMarkup(
  createElement(SiteLayout, null, createElement('p', null, 'page body'))
);

test('a skip link is the first focusable element and targets the main landmark', () => {
  const firstLink = html.match(/<a\b[^>]*>/)?.[0] ?? '';
  const target = firstLink.match(/href="#([^"]+)"/)?.[1];
  assert.ok(target, `first link is ${firstLink}`);
  assert.match(html, new RegExp(`<main\\b[^>]*\\bid="${target}"[^>]*>.*page body`, 's'));
});
