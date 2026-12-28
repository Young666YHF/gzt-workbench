import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { boot, client, PASSPHRASE, setTestPassphrase } from '../helpers/app.js';
import { fixture, migrated, putAside } from '../helpers.js';
import { wireModels } from '../../src/ai/wire.js';
import { createEventHub } from '../../src/server/events.js';
import { checkSecrets } from '../../src/server/config.js';

/**
 * The list of the models over the API (2026-12-21): read, kept, ordered, tested, and the key given from the page
 * written and never read back. Every key, address and name is made up. The secrets file is the test's own under the
 * fixture folder, and its permissions are set by a stand-in; the models are a stand-in fetch that answers as told.
 */

const GLM = { baseUrl: 'https://open.bigmodel.example/api/anthropic', model: 'glm-5.4' };
const HOME = { baseUrl: 'https://home.example', model: 'Qwen4-made-up', apiStyle: 'openai', timeoutMs: 60000, maxTokens: 4096 };
const NEW = { label: '备用', apiStyle: 'openai', baseUrl: 'https://second.example', model: 'qwen-made-up', timeoutMs: 30000, maxTokens: 2048 };
const GLM_KEY = 'a-made-up-glm-key';
const HOME_KEY = 'a-made-up-home-key';
const SECOND_KEY = 'a-made-up-second-key';
const MAIL_PASSWORD = 'a-made-up-mail-password';
const MINUTE = 60 * 1000;
/** Whether any of the secrets the test holds is in a text. (The names of the models are made up too: the word is no sign of a leak.) */
const leaks = (text) => [GLM_KEY, HOME_KEY, SECOND_KEY, MAIL_PASSWORD].some((secret) => text.includes(secret));

/** A workbench with the list of the models wired as the start wires it, signed in. `control` says how the stand-in answers. */
async function signedIn(t, { control = {}, secrets } = {}) {
  const db = migrated();
  const root = fixture('api-models');
  putAside(root);
  const secretsFile = path.join(root, 'secrets', 'secrets.json');
  mkdirSync(path.dirname(secretsFile), { recursive: true });
  writeFileSync(secretsFile, JSON.stringify(secrets ?? { mail: { clientPassword: MAIL_PASSWORD }, ai: { apiKey: GLM_KEY, apiKeys: { 'home.example': HOME_KEY } } }));
  const requests = [];
  const fetch = async (url, init) => {
    const openAi = String(url).endsWith('/v1/chat/completions');
    requests.push({ url: String(url), init, body: JSON.parse(init.body) });
    if (control.homeDown && String(url).startsWith('https://home.example')) throw new TypeError('fetch failed');
    if (control.wait > 0) await new Promise((resolve) => setTimeout(resolve, control.wait));
    if (control.refuse !== undefined && String(url).startsWith(control.refuse.where)) return new Response('no', { status: control.refuse.status });
    const said = typeof control.said === 'function' ? control.said(String(url)) : (control.said ?? '收到');
    const body = openAi
      ? { model: 'qwen-made-up', choices: [{ index: 0, message: { role: 'assistant', content: said }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 4 } }
      : { model: 'glm-5.4', content: [{ type: 'text', text: said }], usage: { input_tokens: 12, output_tokens: 4 } };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const own = { ai: { ...GLM, apiStyle: 'anthropic', timeoutMs: 60000, maxTokens: 2048, apiKey: GLM_KEY, apiKeys: new Map([['home.example', HOME_KEY]]), askedFirst: [HOME] } };
  const logged = [];
  const logger = { info: (message, data) => logged.push({ level: 'info', message, data }), warn: (message, data) => logged.push({ level: 'warn', message, data }), error: (message, data) => logged.push({ level: 'error', message, data }) };
  const hub = createEventHub();
  // Wired as the start wires it: what is passed over is written down for the page.
  const { store, chain } = wireModels({ db, config: own, logger, hub, secretsFile, lockFile: () => {}, fetch });
  const { app, config } = await boot(t, { db, configOverrides: { ai: own.ai }, models: { store, chain }, logger, hub });
  setTestPassphrase(db);
  const c = client(app);
  assert.equal((await c.post('/api/auth/login', { passphrase: PASSPHRASE, device: 'a test' })).statusCode, 200);
  const ids = async () => (await c.get('/api/system/models')).json().models.map((one) => one.id);
  const file = () => JSON.parse(readFileSync(secretsFile, 'utf8'));
  return { app, c, db, config, store, chain, logged, hub, requests, secretsFile, ids, file };
}

/** What was said of the models in the audit file of the month: a line for each change. */
const auditedInFile = (config, action) => {
  const now = new Date();
  const file = path.join(config.audit.dir, `audit-${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}.jsonl`);
  return readFileSync(file, 'utf8').split('\n').filter((line) => line.includes(`"action":"${action}`)).length;
};

test('the models are read with a session only, and nothing of a key is in the answer', async (t) => {
  const { app, c } = await signedIn(t);
  assert.equal((await client(app).get('/api/system/models')).statusCode, 401, 'no session, no list');
  const read = await c.get('/api/system/models');
  assert.equal(read.statusCode, 200);
  const { source, models } = read.json();
  assert.equal(source, 'file');
  assert.deepEqual(models.map(({ label, model, baseUrl, apiStyle, timeoutMs, maxTokens, enabled, purposes, hasKey, state, restingUntil, today, lastOkAt, lastFailure }) => [label, model, baseUrl, apiStyle, timeoutMs, maxTokens, enabled, purposes, hasKey, state, restingUntil, today, lastOkAt, lastFailure]), [
    ['Qwen4-made-up', 'Qwen4-made-up', 'https://home.example', 'openai', 60000, 4096, true, { extract: true, ask: true }, true, 'ready', null, { answered: 0, asked: 0, tokens: 0, askedTokens: 0, passed: 0 }, null, null],
    ['glm-5.4', 'glm-5.4', GLM.baseUrl, 'anthropic', 60000, 2048, true, { extract: true, ask: true }, true, 'ready', null, { answered: 0, asked: 0, tokens: 0, askedTokens: 0, passed: 0 }, null, null],
  ]);
  assert.equal(leaks(JSON.stringify(read.json())), false);
  assert.equal(models.every((one) => !('apiKey' in one)), true);
});

test('a model is added, changed, moved and removed under the session and the token, and each change is one line in the audit table and in the file of the month', async (t) => {
  const { c, db, config } = await signedIn(t);
  // A change without the token is refused, and so is a body that is not JSON.
  const bare = await c.send('POST', '/api/system/models', JSON.stringify(NEW), { 'content-type': 'application/json', 'x-gzt': '1' });
  assert.equal(bare.statusCode, 403);
  const before = auditedInFile(config, 'ai.model.');
  const added = await c.post('/api/system/models', NEW);
  assert.deepEqual([added.statusCode, added.json().model.label, added.json().model.hasKey, added.json().model.state], [201, '备用', false, 'no key']);
  const id = added.json().model.id;
  const changed = await c.patch(`/api/system/models/${id}`, { label: '家里的备用', purposes: { ask: false } });
  assert.deepEqual([changed.statusCode, changed.json().model.label, changed.json().model.purposes], [200, '家里的备用', { extract: true, ask: false }]);
  const home = (await c.get('/api/system/models')).json().models[0].id;
  const moved = await c.post(`/api/system/models/${id}/move`, { beforeId: home });
  assert.deepEqual([moved.statusCode, moved.json().models.slice(0, 2)], [200, [id, home]]);
  const last = await c.post(`/api/system/models/${id}/move`, { beforeId: null });
  assert.equal(last.json().models.at(-1), id);
  const resumed = await c.post(`/api/system/models/${id}/resume`, {});
  assert.deepEqual([resumed.statusCode, resumed.json().model.id], [200, id]);
  const removed = await c.del(`/api/system/models/${id}`);
  assert.deepEqual([removed.statusCode, removed.json().models.length], [200, 2]);
  const rows = db.prepare("SELECT action, target, detail FROM audit_log WHERE action LIKE 'ai.model.%' ORDER BY id").all().map((row) => ({ ...row }));
  assert.deepEqual(rows, [
    { action: 'ai.model.added', target: id, detail: '' },
    { action: 'ai.model.changed', target: id, detail: 'label,purposes' },
    { action: 'ai.model.moved', target: id, detail: `before ${home}` },
    { action: 'ai.model.moved', target: id, detail: 'last' },
    { action: 'ai.model.removed', target: id, detail: '' },
  ]);
  // The file of the month has the same lines. (The finding's own settings write the table alone; a change of the models goes to both, as the spec's 5.7 asks.)
  assert.equal(auditedInFile(config, 'ai.model.') - before, 5);
  assert.equal(leaks(JSON.stringify(rows)), false);
});

test('the stream of events hears of each change to the list, in the model it touched and nothing more', async (t) => {
  const { c, hub } = await signedIn(t);
  const seen = [];
  const original = hub.publish;
  hub.publish = (event, data) => { seen.push({ event, data }); original(event, data); };
  const added = await c.post('/api/system/models', { ...NEW, apiKey: SECOND_KEY });
  const id = added.json().model.id;
  await c.patch(`/api/system/models/${id}`, { enabled: false });
  await c.post(`/api/system/models/${id}/resume`, {});
  await c.del(`/api/system/models/${id}`);
  assert.deepEqual(seen.filter((one) => one.event === 'ai.models'), [
    { event: 'ai.models', data: { what: 'added', id } },
    { event: 'ai.models', data: { what: 'changed', id } },
    { event: 'ai.models', data: { what: 'state', id } },
    { event: 'ai.models', data: { what: 'removed', id } },
  ]);
  assert.equal(leaks(JSON.stringify(seen)), false);
});

test('a key pasted into the address is an invalid request: nothing of it comes back, nothing is written to the log or to the database', async (t) => {
  const { c, db, logged } = await signedIn(t);
  const secret = 'a-key-pasted-where-the-address-goes';
  for (const body of [
    { ...NEW, baseUrl: secret },
    { ...NEW, baseUrl: 'http://second.example' },
    { ...NEW, timeoutMs: 999 },
    { ...NEW, apiKey: 5 },
    { ...NEW, extra: secret },
    { ...NEW, apiKey: secret, model: secret },
  ]) {
    const refused = await c.post('/api/system/models', body);
    assert.deepEqual([refused.statusCode, refused.json()], [400, { error: 'invalid request' }]);
  }
  assert.equal(JSON.stringify(logged).includes(secret), false, 'the log holds nothing of it');
  assert.equal(logged.length, 0, 'and a request that was not made is not worth a line');
  assert.equal(db.prepare("SELECT count(*) AS n FROM settings WHERE key = 'ai.models'").get().n, 0, 'the list is as it was');
});

test('a key given from the page is written to the secrets file and never read back; clearing it takes it out of the file', async (t) => {
  const { c, db, file } = await signedIn(t);
  const added = (await c.post('/api/system/models', NEW)).json().model;
  const id = added.id;
  // The audit says of an addition only whether a key came with it, as it says of a change.
  assert.deepEqual(db.prepare("SELECT action, detail FROM audit_log WHERE action = 'ai.model.added'").all().map((row) => ({ ...row })), [{ action: 'ai.model.added', detail: '' }]);
  const set = await c.patch(`/api/system/models/${id}`, { apiKey: SECOND_KEY });
  assert.deepEqual([set.statusCode, set.json().model.hasKey, set.json().model.state], [200, true, 'ready']);
  assert.deepEqual(file(), { mail: { clientPassword: MAIL_PASSWORD }, ai: { apiKey: GLM_KEY, apiKeys: { 'home.example': HOME_KEY, 'second.example': SECOND_KEY } } });
  assert.deepEqual(db.prepare("SELECT detail FROM audit_log WHERE action = 'ai.model.changed'").all().map((row) => row.detail), ['key']);
  assert.equal(JSON.stringify(set.json()).includes(SECOND_KEY), false);
  const whole = await c.get('/api/system/models');
  assert.equal(JSON.stringify(whole.json()).includes(SECOND_KEY), false, 'not in the list either');
  assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'ai.models'").get().value.includes(SECOND_KEY), false, 'and not in the stored list');
  // It is there for the asking: the model is a step now.
  const cleared = await c.patch(`/api/system/models/${id}`, { clearKey: true });
  assert.deepEqual([cleared.statusCode, cleared.json().model.hasKey, cleared.json().model.state], [200, false, 'no key']);
  assert.deepEqual(file().ai, { apiKey: GLM_KEY, apiKeys: { 'home.example': HOME_KEY } });
  assert.doesNotThrow(() => checkSecrets(file()));
});

test('a model added with its key has it written at once, and the audit of the addition says a key came with it', async (t) => {
  const { c, db, file } = await signedIn(t);
  const added = await c.post('/api/system/models', { ...NEW, apiKey: SECOND_KEY });
  assert.deepEqual([added.statusCode, added.json().model.hasKey, added.json().model.state], [201, true, 'ready']);
  assert.equal(file().ai.apiKeys['second.example'], SECOND_KEY);
  assert.deepEqual(db.prepare("SELECT action, target, detail FROM audit_log WHERE action LIKE 'ai.model.%'").all().map((row) => ({ ...row })), [{ action: 'ai.model.added', target: added.json().model.id, detail: 'key' }]);
});

test('a secrets file that cannot be written keeps the key out and says so: secrets not written, and the list is as it was', async (t) => {
  const { c, db, secretsFile, logged } = await signedIn(t);
  const added = (await c.post('/api/system/models', NEW)).json().model;
  writeFileSync(secretsFile, '{ "ai": ');
  const refused = await c.patch(`/api/system/models/${added.id}`, { apiKey: SECOND_KEY });
  assert.deepEqual([refused.statusCode, refused.json()], [500, { error: 'secrets not written' }]);
  assert.equal(readFileSync(secretsFile, 'utf8'), '{ "ai": ');
  const again = await c.get('/api/system/models');
  assert.deepEqual([again.json().models.at(-1).hasKey, JSON.stringify(again.json()).includes(SECOND_KEY)], [false, false]);
  assert.equal(JSON.stringify(logged).includes(SECOND_KEY), false);
  assert.equal(logged.some((line) => line.level === 'warn'), true, 'what went wrong is said in the log, without the key');
});

test('the refusals: the same model twice, the last model, a test without a key, an unknown id, a body that changes nothing', async (t) => {
  const { c } = await signedIn(t);
  const first = await c.post('/api/system/models', NEW);
  assert.equal(first.statusCode, 201);
  const twice = await c.post('/api/system/models', { ...NEW, baseUrl: 'https://SECOND.example/elsewhere' });
  assert.deepEqual([twice.statusCode, twice.json()], [409, { error: 'model exists' }]);
  const id = first.json().model.id;
  const noKey = await c.post(`/api/system/models/${id}/test`, {});
  assert.deepEqual([noKey.statusCode, noKey.json()], [409, { error: 'no key' }]);
  for (const refused of [await c.patch('/api/system/models/no-such-model', { label: 'x' }), await c.del('/api/system/models/no-such-model'), await c.post('/api/system/models/no-such-model/test', {}), await c.post('/api/system/models/no-such-model/resume', {}), await c.post(`/api/system/models/${id}/move`, { beforeId: 'no-such-model' })]) {
    assert.deepEqual([refused.statusCode, refused.json()], [404, { error: 'not found' }]);
  }
  const nothing = await c.patch(`/api/system/models/${id}`, {});
  assert.equal(nothing.statusCode, 400);
  await c.del(`/api/system/models/${id}`);
  const home = (await c.get('/api/system/models')).json().models[0].id;
  await c.del(`/api/system/models/${home}`);
  const last = await c.del(`/api/system/models/${(await c.get('/api/system/models')).json().models[0].id}`);
  assert.deepEqual([last.statusCode, last.json()], [409, { error: 'last model' }]);
  assert.equal((await c.get('/api/system/models')).json().models.length, 1, 'and it is still there');
});

test('testing a model asks it alone, with a fixed sentence and nothing of the recipient; what it answers is shown once and kept nowhere', async (t) => {
  const { c, db, requests } = await signedIn(t, { control: { said: '收到，一切正常。这是一段很长很长的回答，超过二十个字以后的部分不应该显示出来。' } });
  const home = (await c.get('/api/system/models')).json().models[0];
  // A model that is off can be tested all the same: that is how one is tried before it is trusted.
  await c.patch(`/api/system/models/${home.id}`, { enabled: false });
  // It waits no longer than a quarter of a minute (the design's fifteen seconds): the clock the call is handed is seen as it is made.
  const waits = [];
  const timeout = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => { waits.push(ms); return timeout(ms); };
  let tested;
  try {
    tested = await c.post(`/api/system/models/${home.id}/test`, {});
  } finally {
    AbortSignal.timeout = timeout;
  }
  assert.equal(tested.statusCode, 200);
  assert.deepEqual(waits, [15000], 'one call, waiting fifteen seconds at the most');
  const answer = tested.json();
  assert.deepEqual([answer.ok, typeof answer.tookMs === 'number', [...answer.said].length], [true, true, 20]);
  assert.equal(requests.length, 1, 'it alone is asked');
  const { url, body } = requests[0];
  assert.equal(url, 'https://home.example/v1/chat/completions');
  assert.deepEqual([body.model, body.max_tokens, body.messages.length], ['Qwen4-made-up', 64, 2]);
  assert.equal(body.messages[0].content.includes('basis'), false, 'the instruction of the finding of to-dos is not carried along');
  assert.equal(JSON.stringify(body).includes('岗位') || JSON.stringify(body).includes('待办'), false, 'and neither is anything of the recipient');
  const rows = db.prepare("SELECT kind, status, model, model_id AS modelId, error FROM ai_jobs WHERE kind = 'probe'").all().map((row) => ({ ...row }));
  assert.deepEqual(rows, [{ kind: 'probe', status: 'ok', model: 'Qwen4-made-up', modelId: home.id, error: '' }]);
  assert.equal(JSON.stringify(db.prepare('SELECT * FROM ai_jobs').all()).includes('一切正常'), false, 'what it answered is kept nowhere');
  // The test is no call of the day, and no error of the page's.
  const usage = (await c.get('/api/system/usage')).json();
  assert.deepEqual([usage.today.calls, usage.today.tokens, usage.lastError], [0, 0, '']);
});

test('a test that fails says the kind, does not make the model rest, and is no error of the finding', async (t) => {
  const control = { homeDown: true };
  const { c, db, chain, hub } = await signedIn(t, { control });
  const home = (await c.get('/api/system/models')).json().models[0];
  for (let round = 0; round < 3; round += 1) {
    const tested = await c.post(`/api/system/models/${home.id}/test`, {});
    assert.deepEqual([tested.statusCode, tested.json().ok, tested.json().kind, tested.json().status], [200, false, 'network', 0]);
  }
  assert.deepEqual(chain.state(), [], 'three tests that failed do not make it rest');
  const shown = (await c.get('/api/system/models')).json().models[0];
  assert.deepEqual([shown.state, shown.restingUntil, shown.today.passed, shown.lastFailure], ['ready', null, 0, null]);
  assert.deepEqual(db.prepare("SELECT status, model_id AS modelId, error FROM ai_jobs WHERE kind = 'probe'").all().map((row) => ({ ...row })), [1, 2, 3].map(() => ({ status: 'error', modelId: home.id, error: 'network' })));
  // A refusal says with what it was refused, and how long it waited; the stream is told of the test; and it does not make the model rest either.
  const seen = [];
  const publish = hub.publish;
  hub.publish = (event, data) => { seen.push({ event, data }); publish(event, data); };
  control.homeDown = false;
  control.wait = 5;
  control.refuse = { where: 'https://home.example', status: 429 };
  const refused = (await c.post(`/api/system/models/${home.id}/test`, {})).json();
  assert.deepEqual([refused.ok, refused.kind, refused.status, refused.tookMs >= 4], [false, 'http', 429, true]);
  assert.deepEqual([seen.filter((one) => one.event === 'ai.models'), chain.state()], [[{ event: 'ai.models', data: { what: 'state', id: home.id } }], []]);
  assert.equal((await c.get('/api/system/usage')).json().lastError, '');
});

test('a model that was passed over shows it, with when it will be asked again; "now" asks it again at once, and so does a test it answers', async (t) => {
  const control = { homeDown: true };
  const { c, chain, db } = await signedIn(t, { control });
  const before = Date.now();
  await chain.ask({ system: 'S', user: '{"items":[]}', purpose: 'extract', check: () => true });
  const home = (await c.get('/api/system/models')).json().models[0];
  assert.deepEqual([home.state, home.today.passed, home.lastFailure.kind, home.lastFailure.status], ['resting', 1, 'network', 0]);
  assert.ok(home.restingUntil - before >= 10 * MINUTE && home.restingUntil - Date.now() <= 10 * MINUTE, 'ten minutes from its failure');
  assert.deepEqual(chain.state().map((one) => [one.id, one.failures]), [[home.id, 1]], 'while it rests it is not asked');
  // Passed over for the asking page too: both are counted alike and the latest is said; the asking has its own last failure,
  // and the finding goes on resting as it was (nothing is remembered of a rest for the asking here, so there is none).
  db.prepare('INSERT INTO ai_passes (at, purpose, model_id, model, kind, status, took_ms) VALUES (?, ?, ?, ?, ?, ?, ?)').run(Date.now(), 'ask', home.id, home.model, 'http', 429, 5);
  const still = (await c.get('/api/system/models')).json().models[0];
  assert.deepEqual([still.state, still.today.passed, still.lastFailure.kind, still.lastFailure.status, still.askLastFailure.kind, still.askLastFailure.status, still.askRestingUntil], ['resting', 2, 'http', 429, 'http', 429, null]);
  await c.post(`/api/system/models/${home.id}/resume`, {});
  assert.deepEqual(chain.state(), [], 'and nothing is remembered of it');
  // Passed over again, and then a test it answers: that wakes it too.
  await chain.ask({ system: 'S', user: '{"items":[]}', purpose: 'extract', check: () => true });
  assert.equal((await c.get('/api/system/models')).json().models[0].state, 'resting');
  control.homeDown = false;
  const tested = await c.post(`/api/system/models/${home.id}/test`, {});
  assert.deepEqual([tested.json().ok, chain.state()], [true, []], 'a test it answered wakes it as well');
});

test('usage of the day counts the finding’s calls alone, and says whether any model can be asked', async (t) => {
  const { c, db } = await signedIn(t);
  const put = db.prepare("INSERT INTO ai_jobs (kind, status, model, input_hash, items, input_tokens, output_tokens, took_ms, error, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const now = Date.now();
  put.run('probe', 'ok', 'm', 'probe', 0, 9000, 9000, 1, '', now - 2000);
  put.run('probe', 'error', 'm', 'probe-failed', 0, 0, 0, 1, 'network', now - 1000);
  put.run('extract', 'ok', 'glm-5.4', 'a', 3, 100, 50, 10, '', now - 3000);
  const usage = (await c.get('/api/system/usage')).json();
  assert.deepEqual([usage.on, usage.hasKey, usage.state, usage.today, usage.lastError], [true, true, 'ok', { calls: 1, tokens: 150, items: 3 }, '']);
  const models = (await c.get('/api/system/models')).json().models;
  assert.deepEqual(models.map((one) => [one.today.answered, one.today.tokens, one.today.passed, one.lastOkAt !== null]), [[0, 0, 0, false], [1, 150, 0, true]]);
  // One model that would answer only for another purpose, and the key of the last one that could be asked for the finding taken out: there is nothing to ask, and the finding is as with no key.
  const home = models[0].id;
  const glm = models[1].id;
  await c.patch(`/api/system/models/${home}`, { purposes: { extract: false } });
  await c.patch(`/api/system/models/${glm}`, { clearKey: true });
  const after = (await c.get('/api/system/usage')).json();
  assert.deepEqual([after.hasKey, after.state], [false, 'no key']);
});

test('without the list of the models the addresses that keep it say so, and the usage is read from the key alone', async (t) => {
  const db = migrated();
  const { app } = await boot(t, { db });
  setTestPassphrase(db);
  const c = client(app);
  await c.post('/api/auth/login', { passphrase: PASSPHRASE, device: 'a test' });
  for (const [method, url, body] of [['GET', '/api/system/models', undefined], ['POST', '/api/system/models', NEW], ['POST', '/api/system/models/abc/test', {}]]) {
    const answered = method === 'GET' ? await c.get(url) : await c.post(url, body);
    assert.deepEqual([answered.statusCode, answered.json()], [503, { error: 'models unavailable' }]);
  }
  assert.equal((await c.get('/api/system/usage')).json().state, 'no key');
});

test('a model that is changed on the page is not kept resting: what was remembered of it was of the model it was', async (t) => {
  const { c, chain } = await signedIn(t, { control: { homeDown: true } });
  await chain.ask({ system: 'S', user: '{"items":[]}', purpose: 'extract', check: () => true });
  const home = (await c.get('/api/system/models')).json().models[0];
  assert.equal(home.state, 'resting');
  // Only its name on the page is changed: it is asked again at once all the same.
  assert.equal((await c.patch(`/api/system/models/${home.id}`, { label: '家里的' })).statusCode, 200);
  assert.deepEqual([chain.state(), (await c.get('/api/system/models')).json().models[0].state], [[], 'ready']);
});

test('asking one model again now forgets what was remembered of that one alone: another that rests goes on resting', async (t) => {
  const control = { homeDown: true, refuse: { where: GLM.baseUrl, status: 503 } };
  const { c, chain } = await signedIn(t, { control });
  // A third model, with a key of its own: the two before it can both be passed over.
  assert.equal((await c.post('/api/system/models', { ...NEW, apiKey: SECOND_KEY })).statusCode, 201);
  await chain.ask({ system: 'S', user: '{"items":[]}', purpose: 'extract', check: () => true });
  assert.equal(chain.state().length, 2, 'the first two were passed over, and rest');
  const home = (await c.get('/api/system/models')).json().models[0].id;
  assert.equal((await c.post(`/api/system/models/${home}/resume`, {})).statusCode, 200);
  assert.deepEqual(chain.state().map((one) => one.id !== home), [true], 'the other still rests');
});

test('a model whose size is not set is limited to nothing (2026-12-28): it comes without one from the page, a change takes it off a model or gives it back, and the list says which', async (t) => {
  const { c, requests } = await signedIn(t);
  const { maxTokens, ...unsized } = NEW;
  void maxTokens;
  const added = await c.post('/api/system/models', unsized);
  assert.deepEqual([added.statusCode, added.json().model.maxTokens], [201, null]);
  const id = added.json().model.id;
  // Said as null is the same as not said.
  const asNull = await c.post('/api/system/models', { ...NEW, baseUrl: 'https://third.example', maxTokens: null });
  assert.equal(asNull.json().model.maxTokens, null);
  // Taken off a model that had one from the file, and given back by one change.
  const home = (await c.get('/api/system/models')).json().models[0];
  assert.equal(home.maxTokens, 4096);
  const cleared = await c.patch(`/api/system/models/${home.id}`, { maxTokens: null });
  assert.deepEqual([cleared.statusCode, cleared.json().model.maxTokens], [200, null]);
  const again = await c.patch(`/api/system/models/${home.id}`, { maxTokens: 8192 });
  assert.deepEqual([again.statusCode, again.json().model.maxTokens], [200, 8192]);
  // What is not a size is refused as before: under a thousand and twenty-four, a nought, or a number in quotes.
  for (const bad of [1023, 0, '2048']) {
    assert.deepEqual([(await c.patch(`/api/system/models/${id}`, { maxTokens: bad })).statusCode, (await c.post('/api/system/models', { ...unsized, baseUrl: 'https://fourth.example', maxTokens: bad })).statusCode], [400, 400]);
  }
  // A model is tested with a little asked for whatever its size: the test says whether it can be reached, not what it allows.
  await c.patch(`/api/system/models/${home.id}`, { maxTokens: null });
  const tested = await c.post(`/api/system/models/${home.id}/test`, {});
  assert.deepEqual([tested.statusCode, tested.json().ok, requests.at(-1).body.max_tokens], [200, true, 64]);
  // The usage of the day tells what was used, and has no caps to set it against.
  assert.equal('caps' in (await c.get('/api/system/usage')).json(), false);
});
