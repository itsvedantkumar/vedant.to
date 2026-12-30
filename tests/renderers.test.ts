// Covers lib/renderers.tsx: the table, link, image and redacted renderers, driven
// through Keystatic's real DocumentRenderer from @keystatic/core/renderer and
// react-dom/server's renderToStaticMarkup.
//
// Table: Keystatic calls `block.table` with `{ head, body }` (arrays of
// already-rendered cells), never with `children`.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DocumentRenderer } from '@keystatic/core/renderer';
import { SITE_URL } from '@/lib/constants';
import { componentBlocks, renderers } from '@/lib/renderers';
import { site } from '@/site.config.mjs';

// Minimal Keystatic document tree for a 2-column, header + 2-row table.
// Shape mirrors what the Keystatic table toolbar produces: a `table` node
// whose children are a `table_head` (one `table_row` of `table_cell`s) and a
// `table_body` (N `table_row`s of `table_cell`s); each cell holds a
// `paragraph` of text runs, same as any other Slate-style block content.
function cell(text: string) {
  return {
    type: 'table_cell',
    children: [{ type: 'paragraph', children: [{ text }] }],
  };
}
function row(...cells: ReturnType<typeof cell>[]) {
  return { type: 'table_row', children: cells };
}

const document = [
  {
    type: 'table',
    children: [
      { type: 'table_head', children: [row(cell('Name'), cell('Age'))] },
      {
        type: 'table_body',
        children: [row(cell('Ada'), cell('36')), row(cell('Grace'), cell('85'))],
      },
    ],
  },
] as unknown as Parameters<typeof DocumentRenderer>[0]['document'];

test('table renderer renders thead/tbody with cells in document order', () => {
  const html = renderToStaticMarkup(
    React.createElement(DocumentRenderer, {
      document,
      renderers: renderers as unknown as Parameters<
        typeof DocumentRenderer
      >[0]['renderers'],
    })
  );

  assert.match(html, /<table[^>]*class="[^"]*w-full[^"]*"/);

  // Header row: two <th>, in order, inside <thead>.
  const theadMatch = html.match(/<thead[^>]*>(.*?)<\/thead>/);
  assert.ok(theadMatch, 'expected a <thead> in the output');
  const headCells = [...theadMatch![1].matchAll(/<th[^>]*>(.*?)<\/th>/g)].map((m) =>
    m[1].replace(/<[^>]+>/g, '')
  );
  assert.deepEqual(headCells, ['Name', 'Age']);

  // Body: two rows of <td>, each in order, inside <tbody>.
  const tbodyMatch = html.match(/<tbody[^>]*>(.*?)<\/tbody>/);
  assert.ok(tbodyMatch, 'expected a <tbody> in the output');
  const rows = [...tbodyMatch![1].matchAll(/<tr[^>]*>(.*?)<\/tr>/g)];
  assert.equal(rows.length, 2);
  const bodyCells = rows.map((r) =>
    [...r[1].matchAll(/<td[^>]*>(.*?)<\/td>/g)].map((m) => m[1].replace(/<[^>]+>/g, ''))
  );
  assert.deepEqual(bodyCells, [
    ['Ada', '36'],
    ['Grace', '85'],
  ]);

  // <th> must precede <td> in document order — head before body, not merged.
  assert.ok(html.indexOf('<th') < html.indexOf('<td'));
});

const documentRenderers = renderers as unknown as Parameters<
  typeof DocumentRenderer
>[0]['renderers'];

function renderLink(href: string): string {
  const document = [
    { type: 'paragraph', children: [{ type: 'link', href, children: [{ text: 'x' }] }] },
  ] as unknown as Parameters<typeof DocumentRenderer>[0]['document'];
  return renderToStaticMarkup(
    React.createElement(DocumentRenderer, { document, renderers: documentRenderers })
  );
}

for (const href of [
  'javascript:alert(1)',
  'JavaScript:alert(1)',
  '  javascript:alert(1)',
  'java\tscript:alert(1)',
  '\njavascript:alert(1)',
  'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
  'DATA:text/html,x',
  'vbscript:msgbox(1)',
  ' VBScript:msgbox(1)',
]) {
  test(`link ${JSON.stringify(href)} renders href="#"`, () => {
    const html = renderLink(href);
    assert.match(html, /<a [^>]*href="#"/);
    assert.doesNotMatch(html, /script:|data:/i);
  });
}

for (const href of ['https://example.com/x', 'http://example.com/x', '//example.com/x']) {
  test(`external link ${href} opens in a new tab with rel="noopener noreferrer"`, () => {
    const html = renderLink(href);
    assert.match(html, /target="_blank"/);
    assert.match(html, /rel="noopener noreferrer"/);
    assert.match(html, /href="(https?:)?\/\/example\.com\/x"/);
  });
}

test('a same-site absolute link becomes a root-relative link in the same tab', () => {
  const html = renderLink(`${SITE_URL}/blog/x?a=1#h`);
  assert.match(html, /href="\/blog\/x\?a=1#h"/);
  assert.doesNotMatch(html, /target=/);
});

test('a mailto link stays in the same tab', () => {
  const html = renderLink('mailto:someone@example.com');
  assert.match(html, /href="mailto:someone@example.com"/);
  assert.doesNotMatch(html, /target=/);
});

test('an in-page anchor keeps its fragment', () => {
  assert.match(renderLink('#section'), /href="#section"/);
});

type ImageElement = React.ReactElement<{ src: string }>;

// BodyImage is an async server component, which renderToStaticMarkup cannot
// render, so call it directly with the props the image renderer gave it.
async function renderBodyImage(t: TestContext, src: string) {
  const requested: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    requested.push(String(input));
    return new Response(null, { status: 404 });
  });
  t.mock.method(console, 'warn', () => {});
  const el = renderers.block.image({ src, alt: '' }) as ImageElement;
  const body = el.type as (props: { src: string }) => Promise<ImageElement>;
  const img = await body(el.props);
  return { src: img.props.src, requested };
}

test('a .png asset-host body image is probed and rendered as .webp', async (t) => {
  const { src, requested } = await renderBodyImage(
    t,
    `${site.assetsUrl}/i/post/photo.png`
  );
  assert.equal(src, `${site.assetsUrl}/i/post/photo.webp`);
  assert.deepEqual(requested, [`${site.assetsUrl}/i/post/photo.webp`]);
});

test('an external body image is rendered unchanged', async (t) => {
  const { src } = await renderBodyImage(t, 'https://example.com/a.png');
  assert.equal(src, 'https://example.com/a.png');
});

test('a redacted block renders one sealed strip, outside any paragraph', () => {
  const document = [
    { type: 'paragraph', children: [{ text: 'before' }] },
    {
      type: 'component-block',
      component: 'redacted',
      props: { line: 'r1.sealed' },
      children: [{ type: 'component-inline-prop', children: [{ text: '' }] }],
    },
  ] as unknown as Parameters<typeof DocumentRenderer>[0]['document'];
  const html = renderToStaticMarkup(
    React.createElement(DocumentRenderer, {
      document,
      renderers: documentRenderers,
      componentBlocks,
    })
  );
  assert.equal(html.match(/<button[^>]*class="redacted-strip"/g)?.length, 1);
  // The strip becomes a form when clicked, and a form inside a <p> is invalid.
  assert.doesNotMatch(html, /<p[^>]*>(?:(?!<\/p>).)*<button/);
});
