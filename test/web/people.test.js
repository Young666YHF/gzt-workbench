import test from 'node:test';
import assert from 'node:assert/strict';
import { MOST_FOUND, peopleTally } from '../../web/src/lib/people.ts';

test('what the list of people found by a word says of itself: how many matched, and when some were left out', () => {
  assert.equal(MOST_FOUND, 50);
  assert.equal(peopleTally(120, MOST_FOUND, true), '共 120 人，只列出前 50 个');
  assert.equal(peopleTally(50, 50, false), '共 50 人，已是全部');
  assert.equal(peopleTally(1, 1, false), '共 1 人，已是全部');
});
