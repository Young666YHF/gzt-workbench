import test from 'node:test';
import assert from 'node:assert/strict';
import { modelsView } from '../../src/server/read/models.js';
import { migrated } from '../helpers.js';

/**
 * What the system page is told of the models (2026-12-21): of each model whether it has a key, whether it rests and
 * until when, what it answered today, how often it was passed over, when it last answered and when it was last passed
 * over. Since 2026-12-22 the finding of to-dos and the asking page are told apart: what each answered and spent, and a
 * rest that is the asking's alone. It is read from the lines the calls and the tries left. The store and the chain are
 * stand-ins here: what they say is what a test makes them say; the wiring is the addresses' to test. Every name is made up.
 * The lines are read in the order they were written, so a line of yesterday is written here before those of today.
 * The clock stands at Tuesday, 2026-12-22, ten in the morning.
 */

const NOW = new Date(2026, 11, 22, 10, 0).getTime();
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const HOME = { id: 'home', label: '家里的', apiStyle: 'openai', baseUrl: 'https://home.example', model: 'Qwen4-made-up', timeoutMs: 60000, maxTokens: 4096, enabled: true, purposes: { extract: true, ask: true } };
const GLM = { ...HOME, id: 'glm', label: 'glm-5.4', model: 'glm-5.4', baseUrl: 'https://glm.example' };
const OFF = { ...HOME, id: 'off', label: '停着的', model: 'off-made-up', baseUrl: 'https://off.example', enabled: false };
const BARE = { ...HOME, id: 'bare', label: '没 key 的', model: 'bare-made-up', baseUrl: 'https://bare.example' };

function setup({ keys = ['home.example', 'glm.example', 'off.example'], remembered = [], source = 'page', models = [HOME, GLM, OFF, BARE] } = {}) {
  const db = migrated();
  const store = { list: () => ({ source, models }), hasKey: (entry) => keys.includes(new URL(entry.baseUrl).host) };
  const chain = { state: () => remembered };
  const call = db.prepare("INSERT INTO ai_jobs (kind, status, model, input_hash, items, input_tokens, output_tokens, took_ms, error, at, model_id) VALUES (?, ?, ?, 'h', 2, ?, ?, 5, ?, ?, ?)");
  const tried = db.prepare('INSERT INTO ai_passes (at, purpose, model_id, model, kind, status, took_ms) VALUES (?, ?, ?, ?, ?, ?, ?)');
  /** The page as it stands at `at`, a time as the read modules take it: by default now. */
  const view = (at = NOW) => modelsView(db, { store, chain, now: at });
  return { db, call, tried, view };
}
const one = (shown, id) => shown.models.find((model) => model.id === id);
const NOTHING_TODAY = { answered: 0, asked: 0, tokens: 0, askedTokens: 0, passed: 0 };

test('of each model the page is told whether it is off, without a key, resting until when, or ready; a rest that is over is no rest', () => {
  const resting = { id: HOME.id, purpose: 'extract', failures: 1, restingUntil: NOW + 10 * MINUTE, kind: 'network' };
  const { view } = setup({ remembered: [resting] });
  const [home, glm, off, bare] = view().models;
  assert.deepEqual([home.state, home.restingUntil, home.hasKey], ['resting', NOW + 10 * MINUTE, true]);
  assert.deepEqual([glm.state, glm.restingUntil, glm.hasKey], ['ready', null, true]);
  assert.deepEqual([off.state, off.hasKey], ['off', true]);
  assert.deepEqual([bare.state, bare.hasKey, bare.restingUntil], ['no key', false, null]);
  // A minute after the rest is over it is ready, and nothing is said of a rest.
  const after = one(view(NOW + 10 * MINUTE + 1), HOME.id);
  assert.deepEqual([after.state, after.restingUntil], ['ready', null]);
  // The model as the list keeps it, and nothing else than what the page is told.
  assert.deepEqual(Object.keys(home).sort(), ['apiStyle', 'askLastFailure', 'askRestingUntil', 'baseUrl', 'enabled', 'hasKey', 'id', 'label', 'lastFailure', 'lastOkAt', 'maxTokens', 'model', 'purposes', 'restingUntil', 'state', 'timeoutMs', 'today'].sort());
  assert.deepEqual([home.label, home.model, home.timeoutMs, home.purposes], ['家里的', 'Qwen4-made-up', 60000, { extract: true, ask: true }]);
});

test('a rest remembered for the asking alone is said so, apart from the finding’s state', () => {
  const { tried, view } = setup({ remembered: [{ id: HOME.id, purpose: 'ask', failures: 3, restingUntil: NOW + 5 * MINUTE, kind: 'http' }] });
  tried.run(NOW - 5 * MINUTE, 'ask', HOME.id, HOME.model, 'http', 429, 300);
  const home = one(view(), HOME.id);
  assert.deepEqual([home.state, home.restingUntil, home.askRestingUntil], ['ready', null, NOW + 5 * MINUTE]);
  assert.deepEqual([home.askLastFailure, home.lastFailure], [
    { at: NOW - 5 * MINUTE, kind: 'http', status: 429 },
    { at: NOW - 5 * MINUTE, kind: 'http', status: 429 },
  ]);
  // Once the rest is over nothing is said of it; a model that never rested has nothing said of it.
  assert.equal(one(view(NOW + 5 * MINUTE + 1), HOME.id).askRestingUntil, null);
  assert.deepEqual([one(view(), GLM.id).askRestingUntil, one(view(), GLM.id).askLastFailure], [null, null]);
});

test('the source of the list is said as the store says it', () => {
  assert.deepEqual([setup().view().source, setup({ source: 'file' }).view().source], ['page', 'file']);
});

test('what a model answered today counts the calls of the finding that answered, today, with their tokens; the last time it answered is of any day', () => {
  const { call, view } = setup();
  call.run('extract', 'ok', HOME.model, 100, 50, '', NOW - MINUTE, HOME.id);
  call.run('extract', 'ok', HOME.model, 10, 5, '', NOW - 2 * MINUTE, HOME.id);
  // A test of the model, a call that failed, a call of yesterday: none is an answer of today.
  call.run('probe', 'ok', HOME.model, 9000, 9000, '', NOW - 30 * 1000, HOME.id);
  call.run('extract', 'error', HOME.model, 0, 0, 'network', NOW - 20 * 1000, HOME.id);
  call.run('extract', 'ok', HOME.model, 70, 30, '', NOW - DAY + MINUTE, HOME.id);
  // Another model's call is not this model's.
  call.run('extract', 'ok', GLM.model, 1, 1, '', NOW - MINUTE, GLM.id);
  const home = one(view(), HOME.id);
  assert.deepEqual([home.today, home.lastOkAt], [{ answered: 2, asked: 0, tokens: 165, askedTokens: 0, passed: 0 }, NOW - MINUTE]);
  assert.deepEqual(one(view(), GLM.id).today, { answered: 1, asked: 0, tokens: 2, askedTokens: 0, passed: 0 });
  // A call from before the ids were written is the model's by the name the provider gave.
  call.run('extract', 'ok', HOME.model, 3, 2, '', NOW - 3 * MINUTE, '');
  call.run('extract', 'ok', 'served-under-another-name', 3, 2, '', NOW - 3 * MINUTE, HOME.id);
  assert.deepEqual(one(view(), HOME.id).today, { answered: 4, asked: 0, tokens: 175, askedTokens: 0, passed: 0 });
  // A model that answered nothing today has nothing, and no time it last answered.
  assert.deepEqual([one(view(), OFF.id).today, one(view(), OFF.id).lastOkAt], [NOTHING_TODAY, null]);
});

test('today counts the finding and the asking apart: what each answered and the tokens of each; a call the chain passed over is no answer, and its tokens are written down all the same', () => {
  const { call, view } = setup();
  call.run('extract', 'ok', HOME.model, 100, 50, '', NOW - MINUTE, HOME.id);
  call.run('ask', 'ok', HOME.model, 1000, 200, '', NOW - 2 * MINUTE, HOME.id);
  call.run('ask', 'ok', HOME.model, 300, 100, '', NOW - 3 * MINUTE, HOME.id);
  // One the chain passed over: spent all the same (it has its line), but no answer.
  call.run('ask', 'invalid', HOME.model, 400, 10, '', NOW - 4 * MINUTE, HOME.id);
  call.run('probe', 'ok', HOME.model, 9000, 9000, '', NOW - 5 * MINUTE, HOME.id);
  // Of yesterday, for either purpose: nothing of today.
  call.run('extract', 'ok', HOME.model, 7, 3, '', NOW - DAY + MINUTE, HOME.id);
  call.run('ask', 'ok', HOME.model, 5000, 500, '', NOW - DAY + MINUTE, HOME.id);
  assert.deepEqual(one(view(), HOME.id).today, { answered: 1, asked: 2, tokens: 150, askedTokens: 1600, passed: 0 });
  assert.deepEqual(one(view(), GLM.id).today, NOTHING_TODAY);
});

test('how often a model was passed over today counts the tries of both purposes; when it was last passed over is of any day, the latest one is said, and the asking has its own', () => {
  const { tried, view } = setup();
  tried.run(NOW - DAY + MINUTE, 'extract', HOME.id, HOME.model, 'http', 429, 300);
  tried.run(NOW - 5 * MINUTE, 'extract', HOME.id, HOME.model, 'network', 0, 10700);
  tried.run(NOW - 4 * MINUTE, 'extract', HOME.id, HOME.model, 'timeout', 0, 60000);
  // A try of yesterday is not of today; a try for the asking is counted alike, and one of another model is not this model's.
  tried.run(NOW - 3 * MINUTE, 'ask', HOME.id, HOME.model, 'http', 429, 300);
  tried.run(NOW - 2 * MINUTE, 'extract', GLM.id, GLM.model, 'shape', 200, 900);
  const home = one(view(), HOME.id);
  assert.deepEqual([home.today.passed, home.lastFailure, home.askLastFailure], [3, { at: NOW - 3 * MINUTE, kind: 'http', status: 429 }, { at: NOW - 3 * MINUTE, kind: 'http', status: 429 }]);
  // The finding's own last passing-over is not told apart: the latest of both is what is shown.
  tried.run(NOW - 30 * 1000, 'extract', HOME.id, HOME.model, 'shape', 200, 900);
  assert.deepEqual([one(view(), HOME.id).today.passed, one(view(), HOME.id).lastFailure], [4, { at: NOW - 30 * 1000, kind: 'shape', status: 200 }]);
  assert.deepEqual([one(view(), GLM.id).lastFailure, one(view(), GLM.id).askLastFailure], [{ at: NOW - 2 * MINUTE, kind: 'shape', status: 200 }, null]);
  // One that was never passed over has nothing said of it.
  assert.deepEqual([one(view(), OFF.id).lastFailure, one(view(), OFF.id).askLastFailure], [null, null]);
});

test('the last time a model answered looks at both purposes alike, and says the latest', () => {
  const { call, view } = setup();
  call.run('extract', 'ok', HOME.model, 1, 1, '', NOW - 10 * MINUTE, HOME.id);
  call.run('ask', 'ok', HOME.model, 1, 1, '', NOW - 5 * MINUTE, HOME.id);
  assert.equal(one(view(), HOME.id).lastOkAt, NOW - 5 * MINUTE);
  call.run('extract', 'ok', HOME.model, 1, 1, '', NOW - MINUTE, HOME.id);
  assert.equal(one(view(), HOME.id).lastOkAt, NOW - MINUTE);
  // A test of the model is no answer.
  call.run('probe', 'ok', HOME.model, 1, 1, '', NOW - 30 * 1000, HOME.id);
  assert.equal(one(view(), HOME.id).lastOkAt, NOW - MINUTE);
});

test('read without a time, the page stands at now', () => {
  const { db, view } = setup();
  const at = Date.now();
  db.prepare("INSERT INTO ai_jobs (kind, status, model, input_hash, items, input_tokens, output_tokens, took_ms, error, at, model_id) VALUES ('extract', 'ok', ?, 'h', 2, 100, 50, 5, '', ?, ?)").run(HOME.model, at, HOME.id);
  const home = modelsView(db, { store: { list: () => ({ source: 'page', models: [HOME] }), hasKey: () => true }, chain: { state: () => [] } }).models[0];
  assert.deepEqual([home.today.answered, home.state], [1, 'ready']);
  assert.equal(view !== undefined, true);
});

test('a model whose size is not set is told so (2026-12-28): null, and no number put in its place', () => {
  const { view } = setup({ models: [{ ...HOME, maxTokens: null }, GLM] });
  assert.deepEqual(view().models.map((model) => model.maxTokens), [null, 4096]);
});
