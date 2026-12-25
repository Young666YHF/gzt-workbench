import test from 'node:test';
import assert from 'node:assert/strict';
import { createModelChain } from '../../src/ai/chain.js';
import { createTodoEngine } from '../../src/todo/engine.js';
import { coversBatch, LlmError } from '../../src/todo/llm.js';
import { migrated } from '../helpers.js';
import { makeSeeder } from '../helpers/seed.js';

/**
 * The models the workbench asks, in the order the owner wants them asked (the list is the page's, and a model that
 * keeps failing rests longer each time). The models
 * here answer as a test says; no test speaks to a real one. The clock stands at Thursday, 2026-12-17, ten in the
 * morning, and a test can move it.
 */

const NOW = new Date(2026, 11, 17, 10, 0).getTime();
const MINUTE = 60 * 1000;
const HOME = { id: 'home', model: 'Qwen4-made-up' };
const GLM = { id: 'glm', model: 'glm-5.4' };
const QUESTION = { system: 'S', user: JSON.stringify({ items: [{ id: 1, said: '请于明天17:00前提交报表' }, { id: 2, said: '收到' }] }) };
const SENT = [{ id: 1 }, { id: 2 }];
const answerOf = (text, model) => ({ text, inputTokens: 100, outputTokens: 50, tookMs: 5, model });
const said = (...ids) => JSON.stringify({ items: ids.map((id) => ({ id, needs: true })) });
const gone = (kind, status = 0) => new LlmError(kind, `the model could not be reached (${kind})`, status);
/** Whether an answer is about every item of the batch: the check the finding of to-dos gives. */
const aboutAll = (text) => coversBatch(text, SENT);

/** A model that answers as told: a function of the question and of how many times it was asked. */
function standIn(step, behave = () => answerOf(said(1, 2), step.model)) {
  const calls = [];
  return { ...step, calls, async ask(question) { calls.push(question); return await behave(question, calls.length); } };
}

function chainOf(steps, { start = NOW } = {}) {
  let clock = start;
  const notes = [];
  const heard = [];
  const chain = createModelChain({ steps: () => steps, now: () => clock, onPassed: (note) => notes.push(note), onHeard: (id) => heard.push(id) });
  return { chain, notes, heard, move: (ms) => { clock += ms; }, at: () => clock };
}

/** A call of home that answered and was passed over, as the chain hands it back (nothing is spent in a test's clock). */
const PASSED_BY_HOME = { modelId: 'home', model: HOME.model, kind: 'unreadable', inputTokens: 100, outputTokens: 50, tookMs: 0 };

/** Asks for the finding of to-dos, with the check it gives. */
const ask = (chain, check = aboutAll) => chain.ask({ ...QUESTION, purpose: 'extract', check });
/** What is remembered of one model: null where nothing is. */
const keptOf = (chain, id) => chain.state().find((one) => one.id === id) ?? null;

test('the steps are asked in their order for the purpose asked, and the first that answers is heard with the id of its model', async () => {
  const home = standIn(HOME);
  const glm = standIn(GLM);
  const { chain, notes, heard } = chainOf([home, glm]);
  const answer = await ask(chain);
  assert.deepEqual([answer, home.calls, glm.calls, notes, heard], [{ ...answerOf(said(1, 2), HOME.model), modelId: 'home', passed: [] }, [QUESTION], [], [], ['home']]);
  // The same question goes to whichever is asked.
  const quiet = standIn(HOME, () => { throw gone('network'); });
  const second = chainOf([quiet, glm]);
  const next = await ask(second.chain);
  assert.deepEqual([next.modelId, quiet.calls, glm.calls], ['glm', [QUESTION], [QUESTION]]);
  assert.equal(second.notes.length, 1);
});

test('a chain with nothing to ask for a purpose is not ready, and asking it is a fault', async () => {
  const asked = [];
  const glm = { ...GLM, async ask(question) { asked.push(question); return answerOf(said(1), GLM.model); } };
  const chain = createModelChain({ steps: (purpose) => (purpose === 'extract' ? [glm] : []), now: () => NOW });
  assert.deepEqual([chain.ready('extract'), chain.ready('ask')], [true, false]);
  await assert.rejects(chain.ask({ ...QUESTION, purpose: 'ask' }), TypeError);
  assert.deepEqual(asked, []);
  assert.throws(() => createModelChain({ steps: [] }), TypeError);
});

test('any failure of an earlier model passes over to the next at once, and says what kind it was', async () => {
  const failures = [
    [gone('network'), 'network', 0],
    [gone('timeout'), 'timeout', 0],
    [gone('http', 429), 'http', 429],
    [gone('http', 401), 'http', 401],
    [gone('http', 503), 'http', 503],
    [gone('redirect'), 'redirect', 0],
    [new RangeError('a fault of our own'), 'RangeError', 0],
    [gone('shape', 200), 'shape', 200],
  ];
  for (const [failure, kind, status] of failures) {
    const home = standIn(HOME, () => { throw failure; });
    const glm = standIn(GLM);
    const { chain, notes, at } = chainOf([home, glm]);
    const answer = await ask(chain);
    assert.deepEqual([answer.modelId, home.calls.length, glm.calls.length], ['glm', 1, 1], kind);
    assert.deepEqual(notes, [{ purpose: 'extract', modelId: 'home', model: HOME.model, kind, status, tookMs: 0, restingUntil: at() + 10 * MINUTE }], kind);
  }
});

test('an answer of an earlier model that is not about every item of the batch passes over as unreadable, and the next is asked for the whole batch', async () => {
  for (const text of ['not an answer', '[]', '{"items":[]}', '{"items":[{"id":99,"needs":true}]}', said(2)]) {
    const home = standIn(HOME, () => answerOf(text, HOME.model));
    const glm = standIn(GLM);
    const { chain, notes } = chainOf([home, glm]);
    assert.deepEqual([await ask(chain), glm.calls.length, notes.map((note) => note.kind)], [{ ...answerOf(said(1, 2), GLM.model), modelId: 'glm', passed: [PASSED_BY_HOME] }, 1, ['unreadable']], text);
  }
  // An answer about every item is an answer, whoever it says needs nothing.
  const whole = standIn(HOME, () => answerOf('{"items":[{"id":"1","needs":false},{"id":2,"needs":true}]}', HOME.model));
  const other = standIn(GLM);
  const { chain, notes } = chainOf([whole, other]);
  assert.deepEqual([(await ask(chain)).modelId, other.calls.length, notes.length], ['home', 0, 0]);
});

test('the last model is never judged nor let to rest: its answer comes back as it is, and its failure as the very same error with the model named on it', async () => {
  for (const text of ['not an answer', '{"items":[]}', said(1)]) {
    const glm = standIn(GLM, () => answerOf(text, GLM.model));
    const { chain, notes } = chainOf([standIn(HOME, () => { throw gone('network'); }), glm]);
    assert.deepEqual([await ask(chain), notes.length], [{ ...answerOf(text, GLM.model), modelId: 'glm', passed: [] }, 1], text);
  }
  const failure = gone('timeout');
  const glm = standIn(GLM, () => { throw failure; });
  const { chain, notes } = chainOf([standIn(HOME, () => { throw gone('network'); }), glm]);
  const thrown = await ask(chain).then(() => null, (err) => err);
  assert.deepEqual([thrown === failure, thrown.modelId, thrown.model, notes.map((note) => note.model), chain.state().map((one) => one.id)], [true, 'glm', 'glm-5.4', [HOME.model], ['home']], 'the very same error object, and it is not let to rest');
});

test('a model that cannot be reached rests ten minutes, then twenty, forty, and an hour at the most', async () => {
  const home = standIn(HOME, () => { throw gone('network'); });
  const { chain, move, at } = chainOf([home, standIn(GLM)]);
  const rests = [];
  for (const expected of [10, 20, 40, 60, 60]) {
    await ask(chain);
    rests.push([Math.round((keptOf(chain, 'home').restingUntil - at()) / MINUTE), keptOf(chain, 'home').failures, keptOf(chain, 'home').kind]);
    // While it rests it is not asked; once the rest is over it is asked again.
    await ask(chain);
    move(expected * MINUTE);
  }
  assert.deepEqual(rests, [[10, 1, 'network'], [20, 2, 'network'], [40, 3, 'network'], [60, 4, 'network'], [60, 5, 'network']]);
  assert.equal(home.calls.length, 5);
});

test('a model that answers nothing usable rests ten minutes, then twice as long each time, and six hours at the most', async () => {
  const home = standIn(HOME, (question, count) => { if (count % 2 === 1) throw gone('shape', 200); return answerOf('{"items":[]}', HOME.model); });
  const { chain, move, at } = chainOf([home, standIn(GLM)]);
  const rests = [];
  for (const expected of [10, 20, 40, 80, 160, 320, 360, 360]) {
    await ask(chain);
    rests.push([Math.round((keptOf(chain, 'home').restingUntil - at()) / MINUTE), keptOf(chain, 'home').failures, keptOf(chain, 'home').kind]);
    move(expected * MINUTE);
  }
  assert.deepEqual(rests, [[10, 1, 'shape'], [20, 2, 'unreadable'], [40, 3, 'shape'], [80, 4, 'unreadable'], [160, 5, 'shape'], [320, 6, 'unreadable'], [360, 7, 'shape'], [360, 8, 'unreadable']]);
});

test('one answer clears the count: the failure after it rests ten minutes again, and nothing is remembered of the model', async () => {
  let failing = true;
  const home = standIn(HOME, () => { if (failing) throw gone('network'); return answerOf(said(1, 2), HOME.model); });
  const { chain, move, at } = chainOf([home, standIn(GLM)]);
  await ask(chain);
  move(10 * MINUTE);
  await ask(chain);
  assert.equal(keptOf(chain, 'home').failures, 2);
  move(20 * MINUTE);
  failing = false;
  assert.equal((await ask(chain)).modelId, 'home');
  assert.deepEqual(chain.state(), []);
  failing = true;
  await ask(chain);
  assert.deepEqual(keptOf(chain, 'home'), { id: 'home', purpose: 'extract', failures: 1, restingUntil: at() + 10 * MINUTE, kind: 'network' });
});

test('resume asks a model again at once and clears its count; forget does the same, and neither touches another model', async () => {
  const home = standIn(HOME, () => { throw gone('network'); });
  const other = standIn({ id: 'other', model: 'other' }, () => { throw gone('timeout'); });
  const { chain, move, at } = chainOf([home, other, standIn(GLM)]);
  await ask(chain);
  // Ten minutes on, both rests are over: each is asked again and fails a second time in a row.
  move(10 * MINUTE);
  await ask(chain);
  assert.deepEqual(chain.state().map((one) => [one.id, one.failures]), [['home', 2], ['other', 2]]);
  chain.resume('home');
  assert.deepEqual(chain.state().map((one) => [one.id, one.failures, one.restingUntil - at()]), [['other', 2, 20 * MINUTE]]);
  await ask(chain);
  assert.deepEqual([home.calls.length, keptOf(chain, 'home').failures], [3, 1], 'asked again at once, and counted from the start');
  chain.forget('other');
  assert.deepEqual(chain.state().map((one) => one.id), ['home']);
});

test('each model rests on its own, and the later batches of a round do not wait for the one that failed', async () => {
  const asked = [];
  let clock = NOW;
  // `take` is how long a model keeps the round waiting before it answers or fails.
  const flaky = (step, fail, take = 0) => ({ ...step, async ask(question) { asked.push(step.id); clock += take; if (fail) throw gone('network'); return answerOf(said(1), step.model); } });
  const home = flaky(HOME, true);
  const other = flaky({ id: 'other', model: 'other' }, true, 1);
  const glm = flaky(GLM, false);
  const notes = [];
  const chain = createModelChain({ steps: () => [home, other, glm], now: () => clock, onPassed: (note) => notes.push(note) });
  await ask(chain, () => true);
  assert.deepEqual(asked.splice(0), ['home', 'other', 'glm']);
  // While both rest, a later batch of the round goes straight to the last.
  await ask(chain, () => true);
  assert.deepEqual([asked.splice(0), notes.length], [['glm'], 2]);
  // The rest is counted from each failure of its own: the second failed a moment after the first.
  clock = NOW + 10 * MINUTE - 1;
  await ask(chain, () => true);
  assert.deepEqual(asked.splice(0), ['glm']);
  clock = NOW + 10 * MINUTE;
  await ask(chain, () => true);
  // The first is asked again and fails a second time in a row: it now rests for twenty minutes.
  assert.deepEqual(asked.splice(0), ['home', 'glm']);
  assert.deepEqual(notes.at(-1), { purpose: 'extract', modelId: 'home', model: HOME.model, kind: 'network', status: 0, tookMs: 0, restingUntil: clock + 20 * MINUTE });
});

test('what hears of a passed-over model, or of one that answered, cannot break the batch: a listener that throws changes nothing', async () => {
  const home = standIn(HOME, () => { throw gone('network'); });
  const glm = standIn(GLM);
  const chain = createModelChain({ steps: () => [home, glm], now: () => NOW, onPassed: () => { throw new Error('the line could not be written to the log'); }, onHeard: () => { throw new Error('the stream of events is gone'); } });
  assert.deepEqual([(await ask(chain)).modelId, glm.calls.length], ['glm', 1]);
  assert.deepEqual(chain.state().map((one) => [one.id, one.failures]), [['home', 1]]);
});

test('a model that was changed in the list is not asked under what was remembered of it: nothing of it is kept', async () => {
  const home = standIn(HOME, () => { throw gone('network'); });
  const { chain } = chainOf([home, standIn(GLM)]);
  await ask(chain);
  assert.equal(keptOf(chain, 'home').restingUntil > NOW, true);
  chain.forget('home');
  assert.deepEqual(chain.state(), []);
});

test('what is said of a passed-over model names it and the kind of its failure, never a key, a header, a body or the words of an error', async () => {
  const secret = 'a-key-and-a-body-that-must-not-be-repeated';
  const home = standIn(HOME, () => { throw new Error(`fetch failed for ${secret}`); });
  const { chain, notes } = chainOf([home, standIn(GLM, () => answerOf('{"items":[]}', GLM.model))]);
  await ask(chain);
  assert.equal(notes.length, 1);
  assert.deepEqual(Object.keys(notes[0]).sort(), ['kind', 'model', 'modelId', 'purpose', 'restingUntil', 'status', 'tookMs']);
  assert.equal([JSON.stringify(notes), JSON.stringify(chain.state()), home.model, HOME.id].join(' ').includes(secret), false);
});

/* With the engine that finds the to-dos: the chain is what it asks, and what it writes down names the model of the list. */

function setup(options = {}) {
  const db = migrated();
  const seed = makeSeeder(db);
  const colleague = seed.person('Colleague');
  const single = seed.conversation({ title: 'Direct', type: 'single', peer: colleague });
  const calls = [];
  const notes = [];
  let clock = NOW;
  let usable = true;
  // A model's stand-in reads the batch out of the question, as the workbench writes it, and answers as told.
  const stand = (step, behave) => ({
    ...step,
    async ask({ system, user }) {
      const items = JSON.parse(user).items;
      calls.push({ model: step.model, items });
      const out = await (options.answer ?? (() => undefined))(items, step.model, calls.length);
      if (out instanceof Error) throw out;
      const good = items.map((item) => ({ id: item.id, needs: true, kind: '上报', title: item.said.slice(0, 8), confidence: 0.95, dueText: '', reason: 'r', basis: '' }));
      return { text: typeof out === 'string' ? out : JSON.stringify({ items: out ?? good }), inputTokens: 100, outputTokens: 50, tookMs: 5, model: options.servedAs?.(step) ?? step.model };
    },
  });
  const llm = createModelChain({ steps: () => (usable ? [stand(HOME), stand(GLM)] : []), now: () => clock, onPassed: (note) => notes.push(note) });
  const config = { ai: { baseUrl: 'https://bigmodel.example/api/anthropic', model: GLM.model, apiKey: 'a-made-up-glm-key', timeoutMs: 1000, maxTokens: 2048, dailyCallCap: options.dailyCallCap ?? 30, dailyTokenCap: 200000, batchTokens: 6000, batchItems: options.batchItems ?? 10, intervalMinutes: 10 } };
  const engine = createTodoEngine({ db, config, llm, now: () => clock, publish: () => {}, logger: { info() {}, warn() {}, error() {} } });
  const say = (text = '请于本周五17:00前提交报表') => seed.message(single, { text, from: colleague, at: clock - 60000 });
  const jobs = () => db.prepare('SELECT kind, status, model, model_id AS modelId, error FROM ai_jobs ORDER BY id').all().map((row) => ({ ...row }));
  const candidates = () => db.prepare('SELECT attempts, errors, sent_at AS sentAt, todo_id AS todoId FROM candidate_log ORDER BY message_id').all().map((row) => ({ ...row }));
  const todos = () => db.prepare('SELECT id, title, tier FROM todos ORDER BY id').all().map((row) => ({ ...row }));
  return { engine, calls, notes, say, jobs, candidates, todos, move: (ms) => { clock += ms; }, switchOff: () => { usable = false; } };
}

const HOME_DOWN = (items, model) => (model === HOME.model ? gone('network') : undefined);

test('with the first model out of reach the batch is answered by the next in the same round, and the passed-over try is no call of the day and no failure of the batch', async () => {
  const { engine, calls, notes, say, jobs, candidates, todos } = setup({ answer: HOME_DOWN });
  say();
  assert.deepEqual(await engine.run(), { scored: 1, sent: 1, made: 1 });
  assert.deepEqual(calls.map((call) => call.model), [HOME.model, GLM.model]);
  assert.deepEqual(jobs(), [{ kind: 'extract', status: 'ok', model: GLM.model, modelId: 'glm', error: '' }], 'one call, one line, under the model that answered');
  assert.deepEqual([todos().length, todos()[0].tier], [1, 'high']);
  assert.equal(candidates()[0].errors, 0);
  assert.deepEqual(notes.map((note) => [note.model, note.kind]), [[HOME.model, 'network']]);
});

test("the day's cap is not spent on a model that was passed over", async () => {
  // Two batches, and calls enough for both only if the passed-over tries are not counted: were they, the second
  // batch would never be sent and its to-do would come from the rules alone.
  const { engine, calls, say, jobs, todos } = setup({ answer: HOME_DOWN, dailyCallCap: 2, batchItems: 1 });
  say();
  say('请于明天17:00前提交整改报告');
  await engine.run();
  assert.deepEqual([calls.map((call) => call.model), todos().map((todo) => todo.tier)], [[HOME.model, GLM.model, GLM.model], ['high', 'high']]);
  assert.deepEqual(jobs().map((row) => [row.status, row.model]), [['ok', GLM.model], ['ok', GLM.model]]);
});

test('the later batches of a round do not wait for the model that failed on its first', async () => {
  const { engine, calls, notes, say, jobs, todos, move } = setup({ answer: HOME_DOWN, batchItems: 1 });
  say();
  say('请于明天17:00前提交整改报告');
  await engine.run();
  assert.deepEqual(calls.map((call) => call.model), [HOME.model, GLM.model, GLM.model], 'the second batch goes straight on');
  assert.deepEqual([jobs().length, todos().length, notes.length], [2, 2, 1]);
  // Ten minutes later the first is asked again.
  move(10 * MINUTE);
  say('请于下周三17:00前提交安全报表');
  await engine.run();
  assert.deepEqual(calls.slice(3).map((call) => call.model), [HOME.model, GLM.model]);
});

test('an answer of the first model that says nothing of the batch is passed over, and the batch does not wait for three rounds', async () => {
  const empty = (items, model) => (model === HOME.model ? '{"items":[]}' : undefined);
  const { engine, calls, say, jobs, candidates, todos, notes } = setup({ answer: empty });
  say();
  await engine.run();
  assert.deepEqual([calls.map((call) => call.model), jobs(), candidates()[0].errors, todos().length], [[HOME.model, GLM.model], [{ kind: 'extract', status: 'ok', model: GLM.model, modelId: 'glm', error: '' }], 0, 1]);
  assert.deepEqual(notes.map((note) => note.kind), ['unreadable']);
});

test('an answer of the first model about only some of the batch is passed over, and no row is left waiting', async () => {
  const partial = (items, model) => (model === HOME.model ? JSON.stringify({ items: [{ id: items[0].id, needs: true }] }) : undefined);
  const { engine, calls, say, jobs, candidates, todos } = setup({ answer: partial });
  say();
  say('请于明天17:00前提交整改报告');
  await engine.run();
  assert.deepEqual(calls.map((call) => call.model), [HOME.model, GLM.model]);
  assert.deepEqual([todos().length, candidates().map((row) => [row.attempts, row.todoId !== null]), jobs().map((row) => [row.status, row.model])], [2, [[1, true], [1, true]], [['ok', GLM.model]]]);
});

test('when none can be used the batch waits for the next round and three such rounds make rule to-dos, as with one model', async () => {
  const { engine, calls, say, jobs, candidates, todos, move } = setup({ answer: () => gone('network') });
  say();
  await engine.run();
  await engine.run();
  await engine.run();
  assert.deepEqual(calls.map((call) => call.model), [HOME.model, GLM.model, GLM.model, GLM.model], 'a round in which both failed does not ask the first again');
  assert.deepEqual(jobs().map((row) => [row.status, row.model, row.modelId, row.error]), [['error', GLM.model, 'glm', 'network'], ['error', GLM.model, 'glm', 'network'], ['error', GLM.model, 'glm', 'network']], 'the line names the model that failed, by its name in the list and by its id');
  assert.equal(candidates()[0].errors, 3);
  assert.deepEqual([todos().length, todos()[0].tier], [1, 'rule']);
  // Ten minutes later the first is asked again, and the last is let to rest by nobody.
  move(10 * MINUTE);
  say('请于明天17:00前提交整改报告');
  await engine.run();
  assert.deepEqual(calls.slice(4).map((call) => call.model), [HOME.model, GLM.model]);
});

test('the line of a call says which model of the list answered even where the provider serves it under another name', async () => {
  const { engine, say, jobs } = setup({ servedAs: (step) => (step.id === 'home' ? 'served-under-another-name' : step.model) });
  say();
  await engine.run();
  assert.deepEqual(jobs(), [{ kind: 'extract', status: 'ok', model: 'served-under-another-name', modelId: 'home', error: '' }]);
});

test('with no model to ask the candidates become rule to-dos at once; one switched off in the middle of a round leaves its batch to the rules, and it is no call', async () => {
  const none = setup();
  none.switchOff();
  none.say();
  await none.engine.run();
  assert.deepEqual([none.calls.length, none.todos().map((todo) => todo.tier), none.jobs()], [0, ['rule'], []], 'as with no key');
  const mid = setup({ batchItems: 1, answer: (items, model, count) => {
    // The first model answers the first batch; from then on there is nothing to ask.
    if (count === 1) mid.switchOff();
    return undefined;
  } });
  mid.say();
  mid.say('请于明天17:00前提交整改报告');
  await mid.engine.run();
  assert.deepEqual([mid.calls.length, mid.jobs().length], [1, 1], 'the second batch is not asked, and is no call');
  assert.deepEqual(mid.todos().map((todo) => todo.tier), ['high', 'rule'], 'it is made by the rules at once, as when the model is off or the day is spent');
  // Which message went first is the rules' to say (the surer one is asked first): one was sent and answered, the other never sent, so it neither waited nor failed.
  assert.deepEqual(mid.candidates().map((row) => [row.sentAt !== null, row.attempts, row.errors]).sort(), [[false, 0, 0], [true, 1, 0]]);
});

test('the last model is asked whatever is remembered of it: a rest remembered from when it was not the last fails nobody', async () => {
  let order;
  const home = standIn(HOME, (question, count) => { if (count === 1) throw gone('network'); return answerOf(said(1, 2), HOME.model); });
  const glm = standIn(GLM, () => { throw gone('http', 503); });
  const chain = createModelChain({ steps: () => order, now: () => NOW });
  // Home was passed over while it was not the last, and rests.
  order = [home, standIn(GLM)];
  assert.deepEqual([await ask(chain), keptOf(chain, 'home')?.failures], [{ ...answerOf(said(1, 2), GLM.model), modelId: 'glm', passed: [] }, 1]);
  // The list is turned around under the chain, and nothing tells it: glm fails, and home, the last now, is asked though its rest is not over.
  order = [glm, home];
  assert.deepEqual([await ask(chain), home.calls.length, chain.state().map((one) => one.id)], [{ ...answerOf(said(1, 2), HOME.model), modelId: 'home', passed: [] }, 2, ['glm']]);
});

test('when the last model fails too, the line of the failure names it by the id and the name of the list, and the batch is failed as before', async () => {
  const { engine, notes, say, jobs, candidates } = setup({ answer: (items, model) => (model === HOME.model ? gone('network') : gone('http', 503)) });
  say();
  await engine.run();
  assert.deepEqual(jobs(), [{ kind: 'extract', status: 'error', model: GLM.model, modelId: GLM.id, error: 'http' }], 'one line, of the model that failed; the try before it is no call');
  assert.deepEqual([notes.map((note) => [note.model, note.kind, note.status]), candidates()[0].errors], [[[HOME.model, 'network', 0]], 1]);
});

test('the finding asks the chain for the finding alone: it asks whether anything can be asked, and it asks, in the purpose of the finding and no other', async () => {
  const made = (llm) => {
    const db = migrated();
    const seed = makeSeeder(db);
    const single = seed.conversation({ title: 'Direct', type: 'single', peer: seed.person('Colleague') });
    seed.message(single, { text: '请于本周五17:00前提交报表', from: single.peer, at: NOW - 60000 });
    const config = { ai: { apiKey: 'k', timeoutMs: 1000, maxTokens: 2048, dailyCallCap: 30, dailyTokenCap: 200000, batchTokens: 6000, batchItems: 10, intervalMinutes: 10 } };
    const engine = createTodoEngine({ db, config, llm, now: () => NOW, publish: () => {}, logger: { info() {}, warn() {}, error() {} } });
    const todos = () => db.prepare('SELECT tier FROM todos ORDER BY id').all().map((row) => row.tier);
    return { engine, todos };
  };
  const asked = [];
  const forTheFinding = made({
    ready: (purpose) => { asked.push(['ready', purpose]); return purpose === 'extract'; },
    ask: async ({ purpose, user }) => {
      asked.push(['ask', purpose]);
      const items = JSON.parse(user).items;
      return { text: JSON.stringify({ items: items.map((item) => ({ id: item.id, needs: true, kind: '上报', title: item.said.slice(0, 8), confidence: 0.95, dueText: '', reason: 'r', basis: '' })) }), inputTokens: 1, outputTokens: 1, tookMs: 1, model: 'm' };
    },
  });
  await forTheFinding.engine.run();
  assert.deepEqual([forTheFinding.todos(), asked.length > 0 && asked.every(([, purpose]) => purpose === 'extract')], [['high'], true], asked.map((one) => one.join(':')).join(', '));
  // A chain that has models for another purpose only is asked nothing: the to-do is made by the rules.
  const elsewhere = [];
  const forAnother = made({
    ready: (purpose) => { elsewhere.push(['ready', purpose]); return purpose !== 'extract'; },
    ask: async () => { elsewhere.push('asked'); throw new Error('not reached'); },
  });
  await forAnother.engine.run();
  assert.deepEqual([forAnother.todos(), elsewhere.includes('asked')], [['rule'], false]);
});

test('a model rests for the purpose it failed in, not for another: what is remembered is kept by purpose and by model', async () => {
  const home = standIn(HOME, (question, count) => { if (count === 1) throw gone('network'); return answerOf(said(1, 2), HOME.model); });
  const { chain } = chainOf([home, standIn(GLM)]);
  // Passed over for the finding.
  await ask(chain);
  assert.equal(keptOf(chain, 'home')?.failures, 1);
  // Asked for something else at once: it is asked, and what is remembered for the finding is as it was.
  const other = await chain.ask({ ...QUESTION, purpose: 'ask' });
  assert.deepEqual([other.modelId, home.calls.length, keptOf(chain, 'home')?.failures], ['home', 2, 1]);
});

test('how long a passed-over try took is said of it, by the clock the chain is given', async () => {
  const clock = { at: NOW };
  const notes = [];
  const of = (home) => createModelChain({ steps: () => [home, standIn(GLM)], now: () => clock.at, onPassed: (note) => notes.push(note) });
  // One that answered, and not about the batch.
  const answered = of(standIn(HOME, async () => { clock.at += 7; return answerOf('{"items":[]}', HOME.model); }));
  await ask(answered);
  assert.deepEqual([notes[0].kind, notes[0].tookMs, notes[0].status], ['unreadable', 7, 200]);
  // One that failed.
  notes.length = 0;
  clock.at = NOW;
  const failed = of(standIn(HOME, async () => { clock.at += 9; throw gone('timeout'); }));
  await ask(failed);
  assert.deepEqual([notes[0].kind, notes[0].tookMs, notes[0].status], ['timeout', 9, 0]);
});

test('the line of an answer that cannot be read names the model of the list that gave it', async () => {
  const { engine, jobs, say, notes } = setup({ answer: () => 'this is not json' });
  say();
  await engine.run();
  // The first is passed over (it is not the last, and what it says is not about the batch) and rests; the last answers what cannot be read, three times.
  assert.deepEqual(jobs(), [1, 2, 3].map(() => ({ kind: 'extract', status: 'invalid', model: GLM.model, modelId: GLM.id, error: 'the answer could not be read' })));
  assert.deepEqual(notes.map((note) => [note.model, note.kind]), [[HOME.model, 'unreadable']]);
});

test('a call that answered and was passed over hands its tokens back with the answer (2026-12-22)', async () => {
  const home = standIn(HOME, () => ({ ...answerOf('not an answer', HOME.model), inputTokens: 11, outputTokens: 3 }));
  const glm = standIn(GLM);
  const { chain } = chainOf([home, glm]);
  const answer = await ask(chain);
  assert.deepEqual(answer.passed, [{ modelId: 'home', model: HOME.model, kind: 'unreadable', inputTokens: 11, outputTokens: 3, tookMs: 0 }]);
  // A call that failed before it answered is not among them: nothing it spent is known.
  const quiet = standIn(HOME, () => { throw gone('network'); });
  const second = chainOf([quiet, glm]);
  assert.deepEqual((await ask(second.chain)).passed, []);
});

test('what is given for one call reaches every step as it was given, and nothing is given when nothing was', async () => {
  const seen = [];
  const noting = (step) => ({ ...step, async ask(question) { seen.push(question); return answerOf(said(1, 2), step.model); } });
  const signal = new AbortController().signal;
  const limits = { timeoutMs: 1000, maxTokens: 500, temperature: 0.2 };
  await createModelChain({ steps: (purpose, given) => { assert.deepEqual([purpose, given], ['ask', limits]); return [noting(HOME), noting(GLM)]; } }).ask({ ...QUESTION, purpose: 'ask', limits, signal });
  assert.deepEqual(seen, [{ ...QUESTION, ...limits, signal }]);
  seen.length = 0;
  await createModelChain({ steps: (purpose, given) => { assert.deepEqual([purpose, given], ['extract', {}]); return [noting(HOME)]; } }).ask({ ...QUESTION, purpose: 'extract' });
  assert.deepEqual(seen, [QUESTION]);
});

test('a model that is not the last answers what cannot be read (cut by the limit, without a word): what it spent is handed back with the next one’s answer, and is on the error when the last one fails (2026-12-23)', async () => {
  // Found in review on 2026-12-23: a cut answer spent its tokens; when the model after it failed too, nothing was written of them.
  const cut = () => Object.assign(new LlmError('shape', "the model's answer was truncated", 200), { spent: { inputTokens: 300, outputTokens: 2048 } });
  const passed = { modelId: 'home', model: HOME.model, kind: 'shape', inputTokens: 300, outputTokens: 2048, tookMs: 0 };
  const answered = chainOf([standIn(HOME, () => { throw cut(); }), standIn(GLM)]);
  assert.deepEqual([(await ask(answered.chain)).passed, answered.notes.map((note) => [note.modelId, note.kind])], [[passed], [['home', 'shape']]]);
  // The last model fails: the error that reaches the caller carries what the model before it spent.
  const failing = chainOf([standIn(HOME, () => { throw cut(); }), standIn(GLM, () => { throw gone('network'); })]);
  const thrown = await ask(failing.chain).then(() => null, (err) => err);
  assert.deepEqual([thrown.kind, thrown.modelId, thrown.passed], ['network', 'glm', [passed]]);
  // An error that cannot take the list (a frozen one) is thrown as it is, without the list.
  const frozen = Object.freeze(gone('network'));
  const stiff = chainOf([standIn(HOME, () => { throw cut(); }), standIn(GLM, () => { throw frozen; })]);
  const stiffThrown = await ask(stiff.chain).then(() => null, (err) => err);
  assert.deepEqual([stiffThrown, stiffThrown.passed], [frozen, undefined]);
});

test('a call given up by whoever asked (the workbench is stopping) is not passed over to the next model: nobody is let to rest, and nothing is said of it (2026-12-23)', async () => {
  // Found in review on 2026-12-23: at a stop with a call in hand, every model but the last was written down as passed over, kind aborted, with a warn line each.
  const controller = new AbortController();
  const given = new LlmError('aborted', 'the model could not be reached (given up)');
  const asked = standIn(HOME, () => { controller.abort(); throw given; });
  const glm = standIn(GLM);
  const { chain, notes } = chainOf([asked, glm]);
  const thrown = await chain.ask({ ...QUESTION, purpose: 'extract', check: aboutAll, signal: controller.signal }).then(() => null, (err) => err);
  assert.deepEqual([thrown, glm.calls.length, notes, chain.state()], [given, 0, [], []]);
  // A timeout of the model's own is still a failure of the model: it is passed over as before.
  const slow = standIn(HOME, () => { throw new LlmError('timeout', 'the model could not be reached (timed out)'); });
  const later = standIn(GLM);
  const second = chainOf([slow, later]);
  assert.equal((await second.chain.ask({ ...QUESTION, purpose: 'extract', check: aboutAll, signal: new AbortController().signal })).modelId, 'glm');
  assert.deepEqual(second.notes.map((note) => note.kind), ['timeout']);
});
