// Covers the boundary helper itself (lib/validation.ts) rather than any one
// route: the contract every handler now relies on is that parseJson never
// throws, never echoes the input back, and returns a result you cannot read
// `data` off of without having handled the failure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import {
  parseInput,
  parseJson,
  credentialIdSchema,
  whisperBodySchema,
} from '@/lib/validation';

const schema = z.object({ n: z.number() });

/** Node wants `duplex` for a stream body; the DOM's RequestInit does not know it. */
function post(body: BodyInit): Request {
  const init = { method: 'POST', body, duplex: 'half' };
  return new Request('http://localhost/', init);
}

test('parseJson: a matching body comes back typed', async () => {
  const result = await parseJson(post('{"n":1}'), schema);
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.data.n, 1);
});

test('parseJson: a body that is not JSON is a 400, not a throw', async () => {
  const broken = new ReadableStream<Uint8Array>({
    pull: (controller) => controller.error(new Error('aborted')),
  });
  for (const body of ['<html>', '', broken]) {
    const result = await parseJson(post(body), schema);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.response.status, 400);
    const answer = await result.response.json();
    assert.equal(answer.error, 'invalid_request');
    assert.equal(answer.issues[0].code, 'invalid_json');
  }
});

test('parseJson: reading stops at the cap', async () => {
  let cancelled = false;
  let chunks = 0;
  const long = new ReadableStream<Uint8Array>({
    // 6.4 MB if it is read to the end.
    pull(controller) {
      controller.enqueue(new Uint8Array(64 * 1024).fill(0x20));
      if (++chunks === 100) controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  const result = await parseJson(post(long), schema);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.response.status, 413);
  assert.deepEqual(await result.response.json(), { error: 'too large' });
  assert.ok(cancelled, 'the body stream was left open');
});

test('parseJson: a caller sets its own cap', async () => {
  const body = JSON.stringify({ n: 1 });
  assert.equal((await parseJson(post(body), schema, { maxBytes: 7 })).ok, true);
  assert.equal((await parseJson(post(body), schema, { maxBytes: 6 })).ok, false);
});

test('parseJson: the 400 body never echoes the input or a stack trace', async () => {
  const secretish = 'hunter2-do-not-reflect-me';
  const result = await parseJson(post(JSON.stringify({ n: secretish })), schema);
  assert.equal(result.ok, false);
  if (result.ok) return;
  const raw = JSON.stringify(await result.response.json());
  assert.equal(raw.includes(secretish), false);
  assert.equal(raw.includes('at '), false);
  assert.equal(raw.includes('ZodError'), false);
});

test('parseInput: a per-route failure shape replaces the default body', async () => {
  const result = parseInput({ n: 'x' }, schema, {
    status: 403,
    error: 'nope',
    includeIssues: false,
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.response.status, 403);
  assert.deepEqual(await result.response.json(), { error: 'nope' });
});

test('credentialIdSchema: rejects anything outside the base64url alphabet', () => {
  assert.equal(parseInput({ id: 'AbC-_09' }, credentialIdSchema).ok, true);
  assert.equal(parseInput({ id: '../../etc/passwd' }, credentialIdSchema).ok, false);
  assert.equal(parseInput({ id: '' }, credentialIdSchema).ok, false);
  assert.equal(parseInput({}, credentialIdSchema).ok, false);
});

test('whisperBodySchema: every optional field is type-checked, not just present', () => {
  assert.equal(parseInput({}, whisperBodySchema).ok, true);
  assert.equal(parseInput({ quizOnly: true }, whisperBodySchema).ok, true);
  assert.equal(parseInput({ quizAnswer: {} }, whisperBodySchema).ok, false);
  assert.equal(parseInput({ quizOnly: 'yes' }, whisperBodySchema).ok, false);
  assert.equal(parseInput(null, whisperBodySchema).ok, false);
  assert.equal(parseInput('a string body', whisperBodySchema).ok, false);
});
