import nextVitals from 'eslint-config-next/core-web-vitals';
import nextTs from 'eslint-config-next/typescript';
import security from 'eslint-plugin-security';

const DRAFT_GUARD = {
  selector:
    "MemberExpression[object.property.name='collections'][property.name=/^(posts|daily)$/]",
  message:
    'Read posts and daily entries through lib/posts.ts or lib/daily.ts, which filter out drafts.',
};

// docs/style.md, enforced. Each rule is a regex over class strings: string
// literals and template-literal chunks. The two contrast floors (light text
// below gray-500, dark text below zinc-400) apply to readable text only; WCAG
// 1.4.3 exempts decoration, so a JSX string on an aria-hidden element passes.
const anyString = (pattern, message) => [
  { selector: `Literal[value=/${pattern}/]`, message },
  { selector: `TemplateElement[value.raw=/${pattern}/]`, message },
];
const readableString = (pattern, message) => [
  {
    selector: `JSXOpeningElement:not(:has(JSXAttribute[name.name='aria-hidden'])) > JSXAttribute > Literal[value=/${pattern}/]`,
    message,
  },
  { selector: `:not(JSXAttribute) > Literal[value=/${pattern}/]`, message },
  { selector: `TemplateElement[value.raw=/${pattern}/]`, message },
];
const STYLE_GUARDS = [
  ...anyString(
    'dark:[a-z:-]*gray-[0-9]',
    'Dark greys are zinc: dark:*-zinc-*, never dark:*-gray-* (docs/style.md)'
  ),
  ...anyString(
    '(neutral|slate|stone)-[0-9]',
    'Greys are gray (light) and zinc (dark) only (docs/style.md)'
  ),
  ...anyString(
    'blue-500',
    'The accent is blue-600 / dark:blue-400; blue-500 is under 4.5:1 on white (docs/style.md)'
  ),
  ...anyString(
    '(?<!dark:)(?<!dark:hover:)text-red-400',
    'Error text is text-red-600 dark:text-red-400 (docs/style.md)'
  ),
  ...readableString(
    'text-gray-[1-4]00',
    'Readable text on light is gray-500 or darker (docs/style.md)'
  ),
  ...readableString(
    'dark:([a-z-]+:)*text-zinc-[5-9]00',
    'Readable text on dark is zinc-400 or lighter (docs/style.md)'
  ),
  ...anyString(
    'placeholder-(gray|zinc)-',
    'Placeholders are placeholder:text-gray-500 dark:placeholder:text-zinc-400 (docs/style.md)'
  ),
];

const config = [
  {
    ignores: [
      '.next/**',
      'node_modules/**',
      'public/**',
      'content/**',
      'legacy/site/**',
      'legacy/assets/**',
    ],
  },
  ...nextVitals,
  ...nextTs,
  {
    ...security.configs.recommended,
    rules: {
      ...security.configs.recommended.rules,
      // Flags any bracket-notation property access with a non-literal key
      // (e.g. `obj[key]`) regardless of where `key` comes from. Firing on
      // every dynamic lookup drowns out real findings; disabled at the
      // config level rather than sprinkling per-line disables.
      'security/detect-object-injection': 'off',
      'security/detect-non-literal-fs-filename': 'warn',
    },
  },
  // Drafts must never reach the live site. Only lib/posts.ts and lib/daily.ts
  // touch the posts and daily collections (their getPublished* helpers filter
  // drafts and undated entries), and only lib/reader.ts builds a reader.
  {
    // scripts/audit-content.mjs is the content gate: it reads every entry,
    // drafts included, with its own reader over any root it is given.
    ignores: [
      'lib/posts.ts',
      'lib/daily.ts',
      'lib/reader.ts',
      'scripts/audit-content.mjs',
    ],
    rules: {
      'no-restricted-syntax': ['error', DRAFT_GUARD],
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@keystatic/core/reader',
              message: 'Use the shared reader in lib/reader.ts.',
            },
          ],
        },
      ],
    },
  },
  // The style guide (docs/style.md). This replaces the draft object's
  // no-restricted-syntax for the files it matches, so it carries DRAFT_GUARD
  // too.
  {
    files: ['app/**/*.{ts,tsx}', 'components/**/*.{ts,tsx}', 'lib/**/*.{ts,tsx}'],
    ignores: ['lib/posts.ts', 'lib/daily.ts', 'lib/reader.ts'],
    rules: {
      'no-restricted-syntax': ['error', DRAFT_GUARD, ...STYLE_GUARDS],
    },
  },
];

export default config;
