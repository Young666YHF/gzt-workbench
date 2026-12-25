import test from 'node:test';
import assert from 'node:assert/strict';
import { createPasses, PASSES_KEPT_DAYS } from '../../src/ai/passes.js';
import { migrated } from '../helpers.js';

/**
 * What is kept of the models that were passed over (2026-12-21): one line for each. It is the page's account of a
 * model that was of no use, and no call of the day.
 */

const NOW = new Date(2026, 11, 21, 10, 0).getTime();
const DAY = 86_400_000;
const NOTE = { purpose: 'extract', modelId: 'abc123', model: 'Qwen4-made-up', kind: 'http', status: 429, tookMs: 300, restingUntil: NOW + 600000 };

test('a passed-over try is written down as what it was, without the time it rests until and without a key', () => {
  const db = migrated();
  const passes = createPasses(db);
  const note = { ...NOTE, apiKey: 'a-made-up-key-that-is-not-kept', baseUrl: 'https://home.example' };
  assert.equal(passes.record(note, NOW), 1);
  assert.deepEqual(db.prepare('SELECT * FROM ai_passes').all().map((row) => ({ ...row })), [{ id: 1, at: NOW, purpose: 'extract', model_id: 'abc123', model: 'Qwen4-made-up', kind: 'http', status: 429, took_ms: 300 }]);
});

test('what is older than the days kept is taken out, and nothing younger', () => {
  // Ninety days, as the design says.
  assert.equal(PASSES_KEPT_DAYS, 90);
  const db = migrated();
  const passes = createPasses(db);
  passes.record(NOTE, NOW - 91 * DAY);
  passes.record(NOTE, NOW - 90 * DAY);
  passes.record(NOTE, NOW - 1000);
  assert.equal(passes.prune(NOW - 90 * DAY), 1);
  assert.deepEqual(db.prepare('SELECT at FROM ai_passes ORDER BY id').all().map((row) => row.at), [NOW - 90 * DAY, NOW - 1000]);
});
