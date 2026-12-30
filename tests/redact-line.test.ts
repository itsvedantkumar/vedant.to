// Covers lib/redact-line.mjs: a redacted line is public (it sits in the page
// and in the repo), so only the matching private key may open it, two seals of
// the same words must not look alike, and nothing of the words may show.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateRecoveryKeyPair } from '@/lib/diary/crypto.mjs';
import { LINE_PATTERN, LINE_TEXT_MAX, openLine, sealLine } from '@/lib/redact-line.mjs';

const { publicJwk, privateJwk } = await generateRecoveryKeyPair();
const TEXT = 'the first paragraph\n\nthe second, with an emoji 😛';

test('a sealed line opens to the same paragraphs', async () => {
  assert.equal(await openLine(privateJwk, await sealLine(TEXT, publicJwk)), TEXT);
});

test('line ends become unix ones and the edges are trimmed', async () => {
  const line = await sealLine('  \r\none\r\n\r\ntwo\rthree\n ', publicJwk);
  assert.equal(await openLine(privateJwk, line), 'one\n\ntwo\nthree');
});

test('the same words seal differently every time, and never show', async () => {
  const [a, b] = [await sealLine(TEXT, publicJwk), await sealLine(TEXT, publicJwk)];
  const [, epkA, ivA, ctA] = a.split('.');
  const [, epkB, ivB, ctB] = b.split('.');
  assert.notEqual(epkA, epkB);
  assert.notEqual(ivA, ivB);
  assert.notEqual(ctA, ctB);
  const bytes = Buffer.from(ctA, 'base64url').toString('latin1');
  assert.ok(!bytes.includes('paragraph'));
});

test('another key, a changed character and a malformed string open to null', async () => {
  const line = await sealLine(TEXT, publicJwk);
  const other = await generateRecoveryKeyPair();
  assert.equal(await openLine(other.privateJwk, line), null);

  // One character in each part, none of them the last (whose low bits may be padding).
  const parts = line.split('.');
  for (const at of [1, 2, 3]) {
    const changed = [...parts];
    const swapped = changed[at][5] === 'A' ? 'B' : 'A';
    changed[at] = changed[at].slice(0, 5) + swapped + changed[at].slice(6);
    assert.equal(await openLine(privateJwk, changed.join('.')), null, `part ${at}`);
  }
  for (const bad of [
    '',
    'plain words',
    line.slice(3),
    `r2${line.slice(2)}`,
    `${line} `,
  ]) {
    assert.equal(await openLine(privateJwk, bad), null, bad.slice(0, 20));
  }
});

test('nothing to seal, or too much, throws', async () => {
  await assert.rejects(sealLine('', publicJwk), /needs some text/);
  await assert.rejects(sealLine(' \r\n ', publicJwk), /needs some text/);
  await assert.rejects(
    sealLine('x'.repeat(LINE_TEXT_MAX + 1), publicJwk),
    /at most 4000/
  );
});

test('the shortest and the longest allowed text both fit the pattern', async () => {
  // '€' is three UTF-8 bytes, the most one character can take.
  for (const text of ['x', '€'.repeat(LINE_TEXT_MAX)]) {
    const line = await sealLine(text, publicJwk);
    assert.match(line, LINE_PATTERN);
    assert.equal(await openLine(privateJwk, line), text);
  }
});
