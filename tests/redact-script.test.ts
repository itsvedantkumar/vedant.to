// Covers scripts/redact.mjs's merge input. The script prints the full
// REDACTED_LINES map the operator then writes back to Vercel, where the value is
// sensitive and cannot be read again. Dropping a malformed existing map would
// print a one-line map and the write-back would erase every other line.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

function run(redactedLines: string) {
  return spawnSync(process.execPath, ['scripts/redact.mjs', 'birthday', 'new text'], {
    encoding: 'utf-8',
    env: {
      ...process.env,
      REDACT_PASSWORD: 'misery loves tests',
      REDACTED_LINES: redactedLines,
    },
  });
}

test('existing lines that are not JSON abort without echoing them', () => {
  const res = run('{"interns": SECRET-MARKER');
  assert.notEqual(res.status, 0);
  assert.equal(res.stdout, '');
  assert.match(res.stderr, /REDACTED_LINES is not valid JSON/);
  assert.doesNotMatch(res.stderr, /SECRET-MARKER/);
});

test('existing lines of the wrong shape abort instead of being dropped', () => {
  const res = run('{"Bad Id":1}');
  assert.notEqual(res.status, 0);
  assert.equal(res.stdout, '');
  assert.match(res.stderr, /REDACTED_LINES does not match/);
});
