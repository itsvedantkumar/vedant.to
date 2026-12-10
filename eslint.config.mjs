import nextVitals from 'eslint-config-next/core-web-vitals';
import nextTs from 'eslint-config-next/typescript';
import security from 'eslint-plugin-security';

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
      'no-restricted-syntax': [
        'error',
        {
          selector:
            "MemberExpression[object.property.name='collections'][property.name=/^(posts|daily)$/]",
          message:
            'Read posts and daily entries through lib/posts.ts or lib/daily.ts, which filter out drafts.',
        },
      ],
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
];

export default config;
