// Covers STYLE_GUARDS in eslint.config.mjs, the lint rule that holds app/,
// components/ and lib/ to docs/style.md. The draft guard shares the same
// no-restricted-syntax rule, so it must keep firing where the style guard runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ESLint } from 'eslint';

const eslint = new ESLint({ cwd: process.cwd() });

async function messages(code: string, filePath: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath });
  return result.messages
    .filter((m) => m.ruleId === 'no-restricted-syntax')
    .map((m) => m.message);
}

test('a grey dark class in app/ is reported', async () => {
  const found = await messages(
    'export const c = "text-gray-900 dark:text-gray-400";\n',
    'app/x.tsx'
  );
  // gray-400 is also below the light floor, so the floor reports it as well.
  assert.ok(
    found.some((m) => m.startsWith('Dark greys are zinc')),
    found.join('\n')
  );
  for (const m of found) assert.match(m, /\(docs\/style\.md\)$/);
});

test('light text below gray-500 is reported', async () => {
  const found = await messages(
    'export const P = () => <p className="text-gray-400" />;\n',
    'components/x.tsx'
  );
  assert.equal(found.length, 1);
  assert.match(found[0], /\(docs\/style\.md\)$/);
});

test('aria-hidden decoration may use a light grey', async () => {
  const found = await messages(
    'export const P = () => <p aria-hidden className="text-gray-200" />;\n',
    'app/x.tsx'
  );
  assert.deepEqual(found, []);
});

test('a class string that follows the guide passes', async () => {
  const found = await messages(
    'export const P = ({ x }: { x: string }) => (\n' +
      '  <p className={`text-gray-500 dark:text-zinc-400 hover:text-blue-600 dark:hover:text-blue-400 ${x}`}>\n' +
      '    <span className="text-red-600 dark:text-red-400 placeholder:text-gray-500 dark:placeholder:text-zinc-400" />\n' +
      '  </p>\n' +
      ');\n',
    'app/x.tsx'
  );
  assert.deepEqual(found, []);
});

test('the draft guard still fires where the style guard runs', async () => {
  const found = await messages(
    'declare const reader: { collections: { posts: { all(): unknown } } };\n' +
      'export const all = reader.collections.posts.all();\n',
    'app/x.ts'
  );
  assert.deepEqual(found, [
    'Read posts and daily entries through lib/posts.ts or lib/daily.ts, which filter out drafts.',
  ]);
});

test('tests/ is outside the style guard', async () => {
  const found = await messages(
    'export const c = "text-gray-900 dark:text-gray-400";\n',
    'tests/x.ts'
  );
  assert.deepEqual(found, []);
});
