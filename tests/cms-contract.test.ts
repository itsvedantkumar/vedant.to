// The CMS and the build cannot drift: for every case, the admin UI's verdict
// on Save (the validate of each field in keystatic.config.ts) equals the
// build's verdict on the files that Save writes (scripts/audit-content.mjs,
// which reads them back with Keystatic's reader, and the image checks of
// scripts/sync-images-to-r2.mjs). A case the CMS accepts but the build
// rejects would freeze the live site; the reverse would stop the owner from
// publishing something that works.
//
// The fields come from Keystatic's browser build (the one the admin UI runs,
// whose serializers work), the reader from its Node build, as in production.
// tests/helpers/cms-save.ts mirrors what the admin UI does around them.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { SLUG_PATTERN } from '@/lib/cms-fields.mjs';
import { sealLine } from '@/lib/redact-line.mjs';
import { stub } from '@/tests/alias-hook.mjs';
import {
  cmsLoad,
  cmsSave,
  cmsValidate,
  type Collection,
  type State,
} from '@/tests/helpers/cms-save';

stub('@keystatic/core', '@/tests/fakes/keystatic-core-browser');
// Dynamic, not static: the stub has to be in place before the config loads.
const { default: config } = await import('@/keystatic.config');
const { auditContent } = await import('@/scripts/audit-content.mjs');
const { main: syncImages } = await import('@/scripts/sync-images-to-r2.mjs');

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
type Name = 'posts' | 'daily' | 'quotes';
const collections = config.collections as unknown as Record<Name, Collection>;

const pixels = sharp({
  create: { width: 4, height: 4, channels: 3, background: { r: 30, g: 90, b: 200 } },
});
const PNG = await pixels.clone().png().toBuffer();
const JPEG = await pixels.clone().jpeg().toBuffer();
const WEBP = await pixels.clone().webp().toBuffer();
const GIF = await pixels.clone().gif().toBuffer();

// ── document values as the editor holds them ──────────────────────────────

type Leaf = { text: string; [mark: string]: unknown };
type Node = { type: string; children: (Node | Leaf)[]; [attr: string]: unknown };

const leaves = (children: (Node | Leaf | string)[]) =>
  children.map((c) => (typeof c === 'string' ? { text: c } : c));
const p = (...children: (Node | Leaf | string)[]): Node => ({
  type: 'paragraph',
  children: leaves(children),
});
const li = (text: string, nested?: Node): Node => ({
  type: 'list-item',
  children: [
    { type: 'list-item-content', children: [{ text }] },
    ...(nested ? [nested] : []),
  ],
});
const ul = (...items: Node[]): Node => ({ type: 'unordered-list', children: items });
const ol = (...items: Node[]): Node => ({ type: 'ordered-list', children: items });
const img = (filename: string, content: Uint8Array, alt = '', title = ''): Node => ({
  type: 'image',
  src: { filename, content },
  alt,
  title,
  children: [{ text: '' }],
});
const redacted = (line: string | null, text: string | null): Node => ({
  type: 'component-block',
  component: 'redacted',
  props: { line: { line, text } },
  children: [{ type: 'component-inline-prop', children: [{ text: '' }] }],
});
const SECRET = 'nobody may read this in the repo';
const SEALED = await sealLine(SECRET);
const upload = (filename: string, data: Uint8Array) => ({
  filename,
  data,
  extension: filename.slice(filename.lastIndexOf('.') + 1),
});

function post(fields: State = {}): State {
  return {
    title: { name: 'A post', slug: 'a-post' },
    publishedAt: '2026-01-01',
    updatedAt: null,
    draft: false,
    excerpt: '',
    coverImage: null,
    content: [p('Body.')],
    ...fields,
  };
}

const everyFeature: Node[] = [
  { type: 'heading', level: 2, textAlign: 'center', children: [{ text: 'Two' }] },
  { type: 'heading', level: 3, children: [{ text: 'Three' }] },
  { type: 'heading', level: 4, textAlign: 'end', children: [{ text: 'Four' }] },
  p(
    { text: 'bold', bold: true },
    ' ',
    { text: 'italic', italic: true },
    ' ',
    { text: 'under', underline: true },
    ' ',
    { text: 'struck', strikethrough: true },
    ' ',
    { text: 'code', code: true },
    ' ',
    { text: 'sup', superscript: true },
    ' ',
    { text: 'sub', subscript: true },
    ' ',
    { text: 'kbd', keyboard: true },
    ' ',
    { type: 'link', href: 'https://example.com/a', children: [{ text: 'a link' }] },
    ''
  ),
  ul(li('one', ul(li('nested', ol(li('deeper'))))), li('two')),
  ol(li('first'), li('second')),
  ul(li('a bullet before a numbered list')),
  ol(li('numbered after bullets')),
  ul(li('soft\nbreak in a list item')),
  p('soft\nbreak in a paragraph'),
  { type: 'paragraph', textAlign: 'center', children: [{ text: 'centred' }] },
  { type: 'blockquote', children: [p('quoted')] },
  { type: 'code', children: [{ text: '- not a list\n1986. nor this\n{% nor this %}' }] },
  { type: 'divider', children: [{ text: '' }] },
  img('image.png', PNG, 'a png', 'with a title'),
  img('My Photo.JPG', JPEG, 'a jpeg'),
  img('Café 写真.webp', WEBP, 'a webp'),
  img('loop.gif', GIF, 'a gif', 'looping'),
  p('1986. A great year, as a paragraph'),
];

// ── the build's verdict ────────────────────────────────────────────────────

const IMAGE_REF = /!\[[^\]]*\]\(|^coverImage:/gm;

/** Image references in an entry file: body images plus the cover. */
const imageRefs = (file: string) =>
  readFileSync(file, 'utf8').match(IMAGE_REF)?.length ?? 0;

/**
 * What `npm test` reports about the entries under `root` when it is the
 * repo's content: each entry opens in the CMS without a refusal, saves again
 * with as many image references, and the saved tree passes the audit.
 */
async function savedAgainProblems(root: string): Promise<string[]> {
  const problems: string[] = [];
  const out = mkdtempSync(join(tmpdir(), 'cms-saved-again-'));
  try {
    for (const [name, collection] of Object.entries(collections)) {
      const dir = join(root, collection.path.replace('*', ''));
      if (!existsSync(dir)) continue;
      for (const file of readdirSync(dir)) {
        const slug = file.replace(/\.(mdoc|yaml)$/, '');
        try {
          const state = cmsLoad(root, collection, slug);
          const refused = cmsValidate(collection, state);
          if (refused) problems.push(`${name}/${slug}: ${refused}`);
          cmsSave(out, collection, state);
          const saved = join(
            out,
            collection.path.replace('*', slug) + file.slice(slug.length)
          );
          const [before, after] = [imageRefs(join(dir, file)), imageRefs(saved)];
          if (before !== after)
            problems.push(`${name}/${slug}: ${before} images, ${after} after saving`);
        } catch (err) {
          problems.push(`${name}/${slug}: ${err instanceof Error ? err.message : err}`);
        }
      }
    }
    const { issues } = await auditContent(out);
    problems.push(...issues.map((i) => `saved again: ${i.file}: ${i.message}`));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
  return problems;
}

const R2_ENV = {
  VERCEL: '1',
  VERCEL_ENV: 'production',
  R2_ACCOUNT_ID: 'x',
  R2_ACCESS_KEY_ID: 'x',
  R2_SECRET_ACCESS_KEY: 'x',
  R2_BUCKET_NAME: 'x',
};

/**
 * Everything the build checks on `root` as content: the audit, the image
 * sync (dry) and the saved-again test below. The redirect tests also read
 * content/, but hold for any set of slugs (tests/legacy-redirects.test.ts).
 */
async function gateProblems(t: TestContext, root: string): Promise<string[]> {
  // The sync prints a line per image; the verdict is what counts here.
  for (const method of ['log', 'warn', 'error'] as const)
    t.mock.method(console, method, () => {});
  try {
    const { issues } = await auditContent(root);
    const synced = await syncImages({ root, dry: true, env: { ...R2_ENV } });
    return [
      ...issues.map((i) => `${i.file}: ${i.message}`),
      ...(synced === 0 ? [] : ['images:sync failed']),
      ...(await savedAgainProblems(root)),
    ];
  } finally {
    t.mock.restoreAll();
  }
}

function tempRoot(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'cms-contract-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

// ── the table ──────────────────────────────────────────────────────────────

type Case = {
  name: string;
  collection: Name;
  state: State;
  accepted: boolean;
  /** No entry file can be written, so only the CMS verdict is checked. */
  cmsOnly?: boolean;
  /** What the CMS message must say. */
  message?: RegExp;
};

const cases: Case[] = [
  {
    name: 'a post with only a title and a date',
    collection: 'posts',
    state: post({ content: [p('')] }),
    accepted: true,
  },
  { name: 'a draft', collection: 'posts', state: post({ draft: true }), accepted: true },
  {
    name: 'a post using every enabled feature, with a PNG cover',
    collection: 'posts',
    state: post({
      excerpt: 'A summary.',
      updatedAt: '2026-02-01',
      coverImage: upload('cover.png', PNG),
      content: everyFeature,
    }),
    accepted: true,
  },
  {
    name: 'a daily entry with an image',
    collection: 'daily',
    state: {
      slug: { name: '1-may-2026', slug: '1-may-2026' },
      date: '2026-05-01',
      draft: false,
      content: [p('A day.'), img('day.jpeg', JPEG, 'the day')],
    },
    accepted: true,
  },
  {
    name: 'a post with a redacted line, just typed, between paragraphs',
    collection: 'posts',
    state: post({ content: [p('Before.'), redacted(SEALED, SECRET), p('After.')] }),
    accepted: true,
  },
  {
    name: 'a daily entry that is one redacted line, loaded from a file',
    collection: 'daily',
    state: {
      slug: { name: '2-may-2026', slug: '2-may-2026' },
      date: '2026-05-02',
      draft: false,
      content: [redacted(SEALED, null)],
    },
    accepted: true,
  },
  {
    name: 'an empty redacted line',
    collection: 'posts',
    state: post({ content: [p('Before.'), redacted(null, ' \n')] }),
    accepted: false,
    message: /^A redacted line is empty\. Write its words or remove it\.$/,
  },
  {
    name: 'a redacted line that is not sealed yet',
    collection: 'posts',
    state: post({ content: [redacted(null, SECRET)] }),
    accepted: false,
    message: /^A redacted line is still being encrypted\. Press Save again\.$/,
  },
  {
    name: 'a redacted line over the maximum',
    collection: 'posts',
    state: post({ content: [redacted(null, 'x'.repeat(4001))] }),
    accepted: false,
    message: /longer than 4,000 characters\. Split it into two/,
  },
  {
    name: 'a quote',
    collection: 'quotes',
    state: { slug: { name: 'a-quote', slug: 'a-quote' }, quote: 'Something said.' },
    accepted: true,
  },
  {
    name: 'a list item that starts with a year and a dot',
    collection: 'posts',
    state: post({ content: [p('Intro.'), ul(li('fine'), li('1986. A great year'))] }),
    accepted: false,
    message: /"1986\. A great year".*put a word in front of it/,
  },
  {
    name: 'a nested list item that starts with a dash',
    collection: 'posts',
    state: post({ content: [ul(li('fine', ul(li('- x'))))] }),
    accepted: false,
    message: /"- x"/,
  },
  {
    name: 'a paragraph with Markdoc tag syntax',
    collection: 'posts',
    state: post({ content: [p('{% x %}')] }),
    accepted: false,
    message: /\{% this %\}/,
  },
  {
    name: 'a paragraph with a Markdoc variable',
    collection: 'posts',
    state: post({ content: [p('Hello {% $name %}, welcome')] }),
    accepted: false,
    message: /"Hello \{% \$name %\}, welcome"/,
  },
  {
    name: 'a paragraph with a Markdoc function',
    collection: 'posts',
    state: post({ content: [p('Total: {% fn() %}')] }),
    accepted: false,
    message: /\{% this %\}/,
  },
  {
    name: 'a paragraph of pasted image code',
    collection: 'posts',
    state: post({ content: [p('![diagram](https://example.com/d.png)')] }),
    accepted: false,
    message: /looks like image code/,
  },
  {
    name: 'a divider at the very top, with an image before the next divider',
    collection: 'posts',
    state: post({
      content: [
        { type: 'divider', children: [{ text: '' }] },
        p('text'),
        img('a.png', PNG),
        { type: 'divider', children: [{ text: '' }] },
        p('more'),
      ],
    }),
    accepted: false,
    message: /^(?!.*1986).*no single part.*divider at the very top/,
  },
  {
    name: 'a slug with brackets and a body image',
    collection: 'posts',
    state: post({
      title: { name: 'Proof (part 2)', slug: 'proof-(part-2)' },
      content: [img('a.png', PNG)],
    }),
    accepted: false,
    message: /only lower-case letters, numbers and dashes/,
  },
  {
    name: 'a daily slug with capitals',
    collection: 'daily',
    state: {
      slug: { name: '1 May', slug: '1-May' },
      date: '2026-05-01',
      draft: false,
      content: [p('A day.')],
    },
    accepted: false,
    message: /only lower-case letters, numbers and dashes/,
  },
  {
    name: 'a HEIC image in the body',
    collection: 'posts',
    state: post({ content: [img('IMG_1.HEIC', PNG)] }),
    accepted: false,
    message: /"IMG_1\.HEIC" is a \.heic file/,
  },
  {
    name: 'an image whose file name has brackets',
    collection: 'posts',
    state: post({ content: [img('photo (1).png', PNG)] }),
    accepted: false,
    message: /The image "photo \(1\)\.png" cannot be saved under that file name/,
  },
  {
    name: 'a HEIC cover',
    collection: 'posts',
    state: post({ coverImage: upload('IMG_2.heic', PNG) }),
    accepted: false,
    message: /\.heic file/,
  },
  {
    name: 'a .jpg cover that is not an image',
    collection: 'posts',
    state: post({ coverImage: upload('cover.jpg', new TextEncoder().encode('<html>')) }),
    accepted: false,
    message: /does not contain a PNG, JPEG, WebP or GIF image/,
  },
  {
    name: 'a post without a date',
    collection: 'posts',
    state: post({ publishedAt: null }),
    accepted: false,
  },
  {
    name: 'a post with an empty title',
    collection: 'posts',
    state: post({ title: { name: '', slug: '' } }),
    accepted: false,
    cmsOnly: true,
  },
  {
    name: 'an empty quote',
    collection: 'quotes',
    state: { slug: { name: 'empty', slug: 'empty' }, quote: '' },
    accepted: false,
  },
];

for (const c of cases) {
  test(`${c.accepted ? 'accepted' : 'rejected'} by the CMS and the build: ${c.name}`, async (t) => {
    const collection = collections[c.collection];
    const message = cmsValidate(collection, c.state);
    assert.equal(message === null, c.accepted, `CMS verdict, message: ${message}`);
    if (c.message) assert.match(message ?? '', c.message);
    if (c.cmsOnly) return;

    const root = tempRoot(t);
    cmsSave(root, collection, c.state);
    const problems = await gateProblems(t, root);
    assert.equal(
      problems.length === 0,
      c.accepted,
      `build verdict: ${problems.join('\n')}`
    );
  });
}

test('no save, refused or not, can write the words of a redacted line', (t) => {
  for (const line of [SEALED, null]) {
    const root = tempRoot(t);
    cmsSave(root, collections.posts, post({ content: [redacted(line, SECRET)] }));
    const file = readFileSync(join(root, 'content/posts/a-post.mdoc'), 'utf8');
    assert.ok(file.includes(`line="${line ?? ''}" /%}`), file);
    assert.doesNotMatch(file, /nobody|read this/);
  }
});

test('a saved redacted line opens in the CMS as sealed, plain words as unsealed', (t) => {
  const root = tempRoot(t);
  const open = () => {
    const { content } = cmsLoad(root, collections.posts, 'a-post');
    return (content as Node[]).find((n) => n.type === 'component-block')?.props;
  };
  cmsSave(root, collections.posts, post({ content: [redacted(SEALED, SECRET)] }));
  assert.deepEqual(open(), { line: { line: SEALED, text: null } });

  const path = join(root, 'content/posts/a-post.mdoc');
  writeFileSync(path, readFileSync(path, 'utf8').replace(SEALED, 'typed by hand'));
  assert.deepEqual(open(), { line: { line: null, text: 'typed by hand' } });
});

// ── the real content ───────────────────────────────────────────────────────

test('every entry in content/ can be saved again, keeping every image', async () => {
  assert.deepEqual(await savedAgainProblems(REPO_ROOT), []);
});

test('every slug in content/ uses only a-z, 0-9 and -', () => {
  for (const collection of Object.values(collections)) {
    // Git keeps no empty directory: deleting a collection's last entry removes it.
    const dir = join(REPO_ROOT, collection.path.replace('*', ''));
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir)) {
      assert.match(file.replace(/\.(mdoc|yaml)$/, ''), SLUG_PATTERN.regex);
    }
  }
});
