// Covers components/redacted.tsx's revealed line. PostHog session replay
// records DOM text; only elements carrying its blockClass (`ph-no-capture`) are
// left out, so the decrypted line must carry it or it ends up in recordings.
//
// The component is real JSX, which --experimental-strip-types cannot parse, so
// it is transpiled with the TypeScript compiler the way
// tests/renderers-table.test.ts loads lib/renderers.tsx. Server rendering
// always takes the sealed snapshot, so the seam is `Reveal`, the element
// `Redacted` renders once a line is open.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { readFileSync, writeFileSync, unlinkSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const compiledPath = join(
  process.cwd(),
  `tests/.redacted-compiled.${process.pid}.${Date.now()}.mjs`
);

function cleanup() {
  if (existsSync(compiledPath)) unlinkSync(compiledPath);
}
after(cleanup);

const { outputText } = ts.transpileModule(
  readFileSync(join(process.cwd(), 'components/redacted.tsx'), 'utf-8'),
  {
    compilerOptions: {
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: 'redacted.tsx',
  }
);
writeFileSync(compiledPath, outputText, 'utf-8');
// Dynamic: the module is compiled at test time, so its path does not exist
// until the line above has run.
const { Reveal } = (await import(`file://${compiledPath}`)) as {
  Reveal: (props: { text: string }) => React.ReactElement;
};
cleanup();

test('revealed text is blocked from session replay', () => {
  const html = renderToStaticMarkup(createElement(Reveal, { text: 'secret line' }));
  const classes = html.match(/class="([^"]*)"/)?.[1].split(' ') ?? [];
  assert.ok(classes.includes('ph-no-capture'), `classes were ${JSON.stringify(classes)}`);
  assert.match(html, />secret line</);
});
