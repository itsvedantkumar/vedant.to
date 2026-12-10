// Covers lib/diary/markdown.mjs: a recovered page is the Markdown a person
// would have typed for it, for every node and mark the editor can produce.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { docToMarkdown } from '@/lib/diary/markdown.mjs';

type Mark = { type: string; attrs?: Record<string, unknown> };
type Node = {
  type: string;
  attrs?: Record<string, unknown>;
  marks?: Mark[];
  content?: Node[];
  text?: string;
};

const t = (text: string, ...marks: (string | Mark)[]): Node => ({
  type: 'text',
  text,
  ...(marks.length
    ? { marks: marks.map((m) => (typeof m === 'string' ? { type: m } : m)) }
    : {}),
});
const p = (...content: Node[]): Node => ({ type: 'paragraph', content });
const li = (...content: Node[]): Node => ({ type: 'listItem', content });
const task = (checked: boolean, ...content: Node[]): Node => ({
  type: 'taskItem',
  attrs: { checked },
  content,
});

test('every node and mark of the editor becomes Markdown', () => {
  const doc = {
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 1 }, content: [t('A day')] },
      { type: 'heading', attrs: { level: 3 }, content: [t('Small')] },
      p(
        t('plain, '),
        t('bold', 'bold'),
        t(', '),
        t('italic', 'italic'),
        t(', '),
        t('gone', 'strike'),
        t(', '),
        t('both', 'bold', 'italic'),
        t(' and '),
        t('a link', { type: 'link', attrs: { href: 'https://example.com/a (b)' } }),
        { type: 'hardBreak' },
        t('next line')
      ),
      p(t('# not a heading, 2. not a list, *not emphasis*')),
      {
        type: 'bulletList',
        content: [
          li(p(t('one'))),
          li(p(t('two')), { type: 'bulletList', content: [li(p(t('nested')))] }),
        ],
      },
      {
        type: 'orderedList',
        attrs: { start: 3 },
        content: [li(p(t('third'))), li(p(t('fourth')))],
      },
      {
        type: 'taskList',
        content: [task(true, p(t('done'))), task(false, p(t('to do')))],
      },
      {
        type: 'blockquote',
        content: [p(t('quoted')), p(t('again'))],
      },
      { type: 'horizontalRule' },
      p(),
    ],
  };
  assert.equal(
    docToMarkdown(doc),
    [
      '# A day',
      '',
      '### Small',
      '',
      'plain, **bold**, *italic*, ~~gone~~, ***both*** and [a link](https://example.com/a%20%28b%29)  ',
      'next line',
      '',
      '\\# not a heading, 2. not a list, \\*not emphasis\\*',
      '',
      '- one',
      '- two',
      '  - nested',
      '',
      '3. third',
      '4. fourth',
      '',
      '- [x] done',
      '- [ ] to do',
      '',
      '> quoted',
      '>',
      '> again',
      '',
      '---',
      '',
      '',
    ].join('\n')
  );
});

test('an empty document is an empty page', () => {
  assert.equal(docToMarkdown({ type: 'doc', content: [] }), '');
  assert.equal(docToMarkdown({ type: 'doc' }), '');
});
