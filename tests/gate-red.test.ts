import { test } from 'node:test';
import assert from 'node:assert/strict';

test('gate-red: this failure must stop the merge', () => {
  assert.equal(1, 2);
});
