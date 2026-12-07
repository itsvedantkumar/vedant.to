// Covers app/(site)/layout.tsx, the shell around every public page: keyboard
// users get a skip link to the main landmark before the nav.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import SiteLayout from '@/app/(site)/layout';

const html = renderToStaticMarkup(
  createElement(SiteLayout, null, createElement('p', null, 'page body'))
);

test('a skip link is the first focusable element and targets the main landmark', () => {
  const firstLink = html.match(/<a\b[^>]*>/)?.[0] ?? '';
  const target = firstLink.match(/href="#([^"]+)"/)?.[1];
  assert.ok(target, `first link is ${firstLink}`);
  assert.match(html, new RegExp(`<main\\b[^>]*\\bid="${target}"[^>]*>.*page body`, 's'));
});
