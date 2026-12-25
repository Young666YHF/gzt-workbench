import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { wireModels } from '../../src/ai/wire.js';
import { createPasses } from '../../src/ai/passes.js';
import { createEventHub } from '../../src/server/events.js';
import { fixture, migrated, putAside } from '../helpers.js';

/**
 * The list of the models and the chain that asks them, wired together as the start wires them (2026-12-21): what is
 * passed over is written down for the page, said in the log and told to the streams of events, and nothing of that can
 * break a question. The models answer as a stand-in fetch answers; every name and key is made up.
 * The clock stands at Tuesday, 2026-12-22, ten in the morning.
 */

const NOW = new Date(2026, 11, 22, 10, 0).getTime();
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const HOME = { baseUrl: 'https://home.example', model: 'Qwen4-made-up', apiStyle: 'openai', timeoutMs: 60000, maxTokens: 4096 };
const GLM = { baseUrl: 'https://open.bigmodel.example/api/anthropic', model: 'glm-5.4', apiStyle: 'anthropic', timeoutMs: 60000, maxTokens: 2048 };
const NOTE = { purpose: 'extract', modelId: 'abc123', model: 'Qwen4-made-up', kind: 'http', status: 429, tookMs: 300 };

/** What the start gives the wiring, with a clock a test can move and a log and a stream it can read. */
function parts({ fetch } = {}) {
  const root = fixture('ai-wire');
  putAside(root);
  const secretsFile = path.join(root, 'secrets', 'secrets.json');
  mkdirSync(path.dirname(secretsFile), { recursive: true });
  writeFileSync(secretsFile, JSON.stringify({ mail: { clientPassword: 'a-made-up-mail-password' }, ai: { apiKey: 'a-made-up-glm-key', apiKeys: { 'home.example': 'a-made-up-home-key' } } }));
  const config = { rootDir: root, ai: { ...GLM, apiKey: 'a-made-up-glm-key', apiKeys: new Map([['home.example', 'a-made-up-home-key']]), askedFirst: [HOME] } };
  const logged = [];
  const logger = { info: (message, data) => logged.push({ level: 'info', message, data }), warn: (message, data) => logged.push({ level: 'warn', message, data }), error: (message, data) => logged.push({ level: 'error', message, data }) };
  const hub = createEventHub();
  const seen = [];
  const publish = hub.publish;
  hub.publish = (event, data) => { seen.push({ event, data }); publish(event, data); };
  const clock = { at: NOW };
  return { db: migrated(), config, logger, hub, seen, logged, clock, secretsFile, fetch, now: () => clock.at };
}
/** An empty list, in the shape each way of asking is answered in. */
const EMPTY = (url) => new Response(
  JSON.stringify(String(url).endsWith('/v1/chat/completions') ? { choices: [{ index: 0, message: { role: 'assistant', content: '{}' }, finish_reason: 'stop' }] } : { content: [{ type: 'text', text: '{}' }] }),
  { status: 200, headers: { 'content-type': 'application/json' } },
);
/** Home is out of reach while `control.homeDown` says so; the models answer an empty list. */
const homeReachable = (control) => async (url) => {
  if (control.homeDown && String(url).startsWith('https://home.example')) throw new TypeError('fetch failed');
  return EMPTY(url);
};
const ASK = { system: 'S', user: '{}', purpose: 'extract' };
const tries = (db) => db.prepare('SELECT purpose, model_id AS modelId, model, kind, status FROM ai_passes ORDER BY id').all().map((row) => ({ ...row }));

test('at a start, what was passed over before the days kept is taken out, and nothing younger', () => {
  const given = parts();
  const passes = createPasses(given.db);
  passes.record(NOTE, NOW - 91 * DAY);
  passes.record(NOTE, NOW - 90 * DAY);
  passes.record(NOTE, NOW - MINUTE);
  wireModels(given);
  assert.deepEqual(given.db.prepare('SELECT at FROM ai_passes ORDER BY id').all().map((row) => row.at), [NOW - 90 * DAY, NOW - MINUTE]);
});

test('a model that is passed over is written down, said in the log and told to the streams of events; the chain keeps time by the clock it is given', async () => {
  const control = { homeDown: true };
  const given = parts({ fetch: homeReachable(control) });
  const { chain, store } = wireModels(given);
  const [home, glm] = store.list().models;
  const answer = await chain.ask(ASK);
  assert.deepEqual([answer.modelId, tries(given.db)], [glm.id, [{ purpose: 'extract', modelId: home.id, model: HOME.model, kind: 'network', status: 0 }]]);
  assert.deepEqual(given.logged.filter((one) => one.level === 'warn').map((one) => one.message), ['a model asked first was of no use; the next one is asked']);
  // What was passed over and what answered are both told, by the id of the model and by nothing else.
  assert.deepEqual(given.seen.filter((one) => one.event === 'ai.models'), [{ event: 'ai.models', data: { what: 'state', id: home.id } }, { event: 'ai.models', data: { what: 'state', id: glm.id } }]);
  assert.deepEqual(chain.state().map((one) => one.restingUntil), [NOW + 10 * MINUTE]);
  // Its rest over and it reachable again, it is the first asked; that it answered is told too, and nothing is remembered of it.
  control.homeDown = false;
  given.clock.at += 11 * MINUTE;
  await chain.ask(ASK);
  assert.deepEqual([chain.state(), given.seen.at(-1)], [[], { event: 'ai.models', data: { what: 'state', id: home.id } }]);
});

test('a line that cannot be written down breaks nothing: the next model is asked all the same, and it is said in the log', async () => {
  const given = parts({ fetch: homeReachable({ homeDown: true }) });
  const wired = wireModels(given);
  // The table the lines are written to is gone after the start.
  given.db.exec('DROP TABLE ai_passes');
  const { chain, store } = wired;
  const [, glm] = store.list().models;
  assert.equal((await chain.ask(ASK)).modelId, glm.id);
  assert.deepEqual(given.logged.filter((one) => one.level === 'warn').map((one) => one.message), ['a model asked first was of no use; the next one is asked', 'a model that was passed over could not be written down']);
  assert.deepEqual(given.seen.filter((one) => one.event === 'ai.models').map((one) => one.data.id), [store.list().models[0].id, glm.id], 'and the stream is told of it all the same');
});

test('the chain is given, for each purpose, the models that serve it, in their order', async () => {
  const given = parts({ fetch: EMPTY });
  const { chain, store } = wireModels(given);
  const [home, glm] = store.list().models;
  store.update(home.id, { purposes: { extract: false } });
  assert.deepEqual([(await chain.ask({ ...ASK, purpose: 'extract' })).modelId, (await chain.ask({ ...ASK, purpose: 'ask' })).modelId], [glm.id, home.id]);
  assert.deepEqual(tries(given.db), [], 'nothing was passed over: each was the first that could be asked for what was asked');
});
