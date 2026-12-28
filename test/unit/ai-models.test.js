import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createModelStore, ModelRefusal } from '../../src/ai/models.js';
import { checkSecrets } from '../../src/server/config.js';
import { MOST_OUTPUT_TOKENS } from '../../src/todo/llm.js';
import { fixture, migrated, putAside } from '../helpers.js';

/**
 * The list of the models the workbench may ask, as the system page keeps it (2026-12-21): where it is stored, how the
 * first one is taken from the configuration file, what the page may send, and how a key given from the page is
 * written. Every key, address and name here is made up; the secrets file is one of the test's own under the fixture
 * folder, and its permissions are set by a stand-in.
 */

const GLM = { baseUrl: 'https://open.bigmodel.example/api/anthropic', model: 'glm-5.4' };
const HOME = { baseUrl: 'https://home.example', model: 'Qwen4-made-up', apiStyle: 'openai', timeoutMs: 60000, maxTokens: 4096 };
const NEW = { label: '备用', apiStyle: 'openai', baseUrl: 'https://second.example', model: 'qwen-made-up', timeoutMs: 30000, maxTokens: 2048 };
const GLM_KEY = 'a-made-up-glm-key';
const HOME_KEY = 'a-made-up-home-key';
const SECOND_KEY = 'a-made-up-second-key';
const NEW_GLM_KEY = 'a-made-up-new-glm-key';
const MAIL_PASSWORD = 'a-made-up-mail-password';

function setup(name) {
  const root = fixture(`ai-models-${name}`);
  // A file left by the run before (a slot that was not renamed away, a key) is not what this run is to find.
  putAside(root);
  const secretsFile = path.join(root, 'secrets', 'secrets.json');
  mkdirSync(path.dirname(secretsFile), { recursive: true });
  writeFileSync(secretsFile, JSON.stringify({ mail: { clientPassword: MAIL_PASSWORD }, ai: { apiKey: GLM_KEY, apiKeys: { 'home.example': HOME_KEY } } }));
  const db = migrated();
  const requests = [];
  // Each is answered in its own way, by the shape of what it was asked.
  const fetch = async (url, init) => {
    requests.push({ url: String(url), init });
    const openAi = String(url).endsWith('/v1/chat/completions');
    return new Response(
      openAi ? JSON.stringify({ model: 'qwen-made-up', choices: [{ index: 0, message: { role: 'assistant', content: '{}' }, finish_reason: 'stop' }] }) : JSON.stringify({ model: 'glm-5.4', content: [{ type: 'text', text: '{}' }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };
  const config = { ai: { ...GLM, apiStyle: 'anthropic', timeoutMs: 60000, maxTokens: 2048, apiKey: GLM_KEY, apiKeys: new Map([['home.example', HOME_KEY]]), askedFirst: [HOME] } };
  const locked = [];
  const made = (overrides = {}) => createModelStore({ db, config, secretsFile, lockFile: (file) => locked.push(file), fetch, ...overrides });
  const audits = [];
  return {
    root, secretsFile, db, config, requests, locked, audits, made,
    store: made(),
    audit: (action, id, detail) => audits.push({ action, id, detail }),
    file: () => JSON.parse(readFileSync(secretsFile, 'utf8')),
    stored: () => db.prepare("SELECT value FROM settings WHERE key = 'ai.models'").get()?.value ?? null,
    ids: () => made().list().models.map((one) => one.id),
  };
}

/** What a call that was refused threw; null when it was not. */
function refusalOf(work) {
  try {
    work();
    return null;
  } catch (err) {
    return err;
  }
}
const said = (refusal) => [refusal instanceof ModelRefusal, refusal.status, refusal.code];

test('with nothing stored the list is the configuration file’s, under ids that are the same at every start, and nothing is written', () => {
  const one = setup('file-list');
  const other = setup('file-list-again');
  assert.deepEqual([one.store.list().source, one.stored()], ['file', null]);
  assert.deepEqual(one.store.list(), other.store.list());
  assert.deepEqual(one.store.list().models.map(({ label, model, baseUrl, enabled, purposes, apiStyle, timeoutMs, maxTokens }) => [label, model, baseUrl, apiStyle, timeoutMs, maxTokens, enabled, purposes]), [
    ['Qwen4-made-up', 'Qwen4-made-up', 'https://home.example', 'openai', 60000, 4096, true, { extract: true, ask: true }],
    ['glm-5.4', 'glm-5.4', GLM.baseUrl, 'anthropic', 60000, 2048, true, { extract: true, ask: true }],
  ]);
  assert.notEqual(one.ids()[0], one.ids()[1]);
  assert.deepEqual([one.locked.length, one.requests.length], [0, 0]);
});

test('the first change writes the file’s list first and then the change; from then on the file is not read, and a store made later reads what was stored', () => {
  const s = setup('first-change');
  s.store.add(NEW, { audit: s.audit });
  assert.deepEqual([s.store.list().source, JSON.parse(s.stored()).map((one) => one.model)], ['page', ['Qwen4-made-up', 'glm-5.4', 'qwen-made-up']]);
  // What the configuration file says now would only be read at a start.
  s.config.ai.askedFirst = [];
  s.config.ai.model = 'glm-4.9';
  assert.deepEqual(s.store.list().models.map((one) => one.model), ['Qwen4-made-up', 'glm-5.4', 'qwen-made-up']);
  assert.deepEqual(s.made().list(), s.store.list());
});

test('a stored list that cannot be read is as good as none: the file’s list is read, and the next change writes over it', () => {
  const s = setup('stored-broken');
  for (const stored of ['not a list', '[1, "x"]', '{}']) {
    s.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('ai.models', ?)").run(stored);
    assert.deepEqual([s.store.list().source, s.store.list().models.length], ['file', 2], stored);
  }
});

test('a model is added with a name, a protocol, an address, a model, a wait and a size, on and serving both purposes; a name left empty is the model’s own', () => {
  const s = setup('add');
  const added = s.store.add(NEW, { audit: s.audit });
  assert.deepEqual(added, { id: added.id, label: '备用', apiStyle: 'openai', baseUrl: 'https://second.example', model: 'qwen-made-up', timeoutMs: 30000, maxTokens: 2048, enabled: true, purposes: { extract: true, ask: true } });
  const bare = s.store.add({ ...NEW, baseUrl: 'https://third.example', label: '   ' }, { audit: s.audit });
  assert.equal(bare.label, 'qwen-made-up');
  // The audit of an addition says whether a key came with it, and nothing of the model.
  assert.deepEqual(s.audits, [{ action: 'ai.model.added', id: added.id, detail: '' }, { action: 'ai.model.added', id: bare.id, detail: '' }]);
  // The new one is last: it is asked after the two that were there.
  assert.equal(s.store.list().models.at(-1).id, bare.id);
  const keyed = s.store.add({ ...NEW, baseUrl: 'https://fourth.example', apiKey: SECOND_KEY }, { audit: s.audit });
  assert.deepEqual([s.audits.at(-1), s.store.hasKey(keyed)], [{ action: 'ai.model.added', id: keyed.id, detail: 'key' }, true]);
  // Room at the ends of a name comes off, a line break at the end included; inside the name it is not a name.
  assert.equal(s.store.add({ ...NEW, baseUrl: 'https://sixth.example', model: ' qwen-made-up\n' }).model, 'qwen-made-up');
});

test('what is not a model is an invalid request, and nothing of what was sent is said back or kept', () => {
  const s = setup('invalid');
  const secret = 'a-key-pasted-where-it-does-not-belong';
  const bad = [
    [{ ...NEW, extra: 1 }, 'a field that is not read'],
    [{ ...NEW, baseUrl: 'http://second.example' }, 'not https'],
    [{ ...NEW, baseUrl: secret }, 'a key where the address goes'],
    [{ ...NEW, baseUrl: 'https://second.example ' }, 'room at the end'],
    [{ ...NEW, label: secret.repeat(3) }, 'a name too long'],
    [{ ...NEW, timeoutMs: 999 }, 'under a second'],
    [{ ...NEW, maxTokens: 1023 }, 'under a thousand and twenty-four'],
    [{ ...NEW, timeoutMs: '30000' }, 'a number in quotes'],
    [{ ...NEW, apiStyle: 'grpc' }, 'a protocol that is not one'],
    [{ ...NEW, model: '' }, 'no model'],
    [{ ...NEW, model: 'two words\nand a line' }, 'a line break in the model'],
    [{ ...NEW, apiKey: `${secret} ${secret}` }, 'a key with room in it'],
    // Seen in review (2026-12-22): a key copied off a page can end in an invisible mark. It would be kept, and every call would fail as if the model could not be reached.
    [{ ...NEW, apiKey: 'sk-made-up\u200b' }, 'a key ending in a zero-width space'],
    [{ ...NEW, apiKey: 'sk-made-up\u2060key' }, 'a key with a word joiner in it'],
    [{ ...NEW, apiKey: 'sk-made-up\u007f' }, 'a key ending in a control character'],
    [{ ...NEW, apiKey: 'clé-made-up' }, 'a key with a letter outside ASCII'],
    [{ ...NEW, apiKey: '' }, 'an empty key'],
    [{ ...NEW, apiKey: 'k'.repeat(4097) }, 'a key too long'],
    [{ ...NEW, baseUrl: `https://${'a'.repeat(2000)}` }, 'an address too long'],
    [{ ...NEW, model: 'm'.repeat(121) }, 'a model name too long'],
    [{ ...NEW, model: ' \t ' }, 'a model name that is room only'],
    [{ ...NEW, enabled: 'yes' }, 'a switch in quotes'],
    [{ ...NEW, purposes: ['extract'] }, 'purposes as a list'],
    [{ ...NEW, purposes: { extract: true, summarize: true } }, 'a purpose that is not one'],
    ['a model', 'a string'],
    [null, 'nothing'],
    [[], 'a list'],
    [undefined, 'not given'],
  ];
  for (const [input, why] of bad) {
    const refusal = refusalOf(() => s.store.add(input, { audit: s.audit }));
    assert.deepEqual(said(refusal), [true, 400, 'invalid request'], why);
    assert.equal([JSON.stringify(refusal), String(refusal)].join(' ').includes(secret), false, why);
  }
  assert.deepEqual([s.store.list().models.length, s.stored(), s.audits.length, s.locked.length], [2, null, 0, 0], 'nothing was written anywhere');
});

test('a key is never taken for the name or the label of a model: the key sent with it, or one the workbench already holds, is an invalid request, and nothing of it is kept', () => {
  const s = setup('key-as-name');
  const sent = 'a-made-up-key-sent-along-with-the-model';
  for (const [input, why] of [
    [{ ...NEW, apiKey: sent, model: sent }, 'the key sent, again as the model'],
    [{ ...NEW, apiKey: sent, label: `模型 ${sent}` }, 'the key sent, inside the label'],
    [{ ...NEW, model: HOME_KEY }, 'a key the workbench holds, as the model'],
    [{ ...NEW, label: `备用（${GLM_KEY}）` }, 'a key the workbench holds, inside the label'],
  ]) {
    const refusal = refusalOf(() => s.store.add(input, { audit: s.audit }));
    assert.deepEqual(said(refusal), [true, 400, 'invalid request'], why);
    assert.equal([JSON.stringify(refusal), String(refusal?.message)].join(' ').includes('made-up'), false);
  }
  const [home] = s.store.list().models;
  const asName = refusalOf(() => s.store.update(home.id, { model: sent, apiKey: sent }));
  assert.deepEqual(said(asName), [true, 400, 'invalid request']);
  const held = refusalOf(() => s.store.update(home.id, { label: HOME_KEY }));
  assert.deepEqual(said(held), [true, 400, 'invalid request']);
  assert.deepEqual([s.stored(), s.audits.length, s.locked.length], [null, 0, 0]);
});

test('the same model at the same host is refused, whatever the path or the writing of the host: model exists', () => {
  const s = setup('twice');
  const first = s.store.add(NEW);
  const again = refusalOf(() => s.store.add({ ...NEW, label: 'another name', baseUrl: 'https://SECOND.example:443/another/path' }));
  assert.deepEqual(said(again), [true, 409, 'model exists']);
  // Changed into one that is there already is the same thing.
  const third = s.store.add({ ...NEW, baseUrl: 'https://third.example' });
  const into = refusalOf(() => s.store.update(third.id, { baseUrl: 'https://second.example' }));
  assert.deepEqual(said(into), [true, 409, 'model exists']);
  assert.equal(s.store.list().models.length, 4);
});

test('at most eight models', () => {
  const s = setup('eight');
  for (let index = 3; index <= 8; index += 1) s.store.add({ ...NEW, baseUrl: `https://host${index}.example` });
  assert.equal(s.store.list().models.length, 8);
  const ninth = refusalOf(() => s.store.add({ ...NEW, baseUrl: 'https://host9.example' }));
  assert.deepEqual(said(ninth), [true, 400, 'invalid request']);
});

test('update changes only what it is given and keeps the id; an unknown id is not found; a key to set and a key to clear at once are an invalid request', () => {
  const s = setup('update');
  const [home] = s.store.list().models;
  const changed = s.store.update(home.id, { label: '家里的', timeoutMs: 90000 }, { audit: s.audit });
  assert.deepEqual(changed, { ...home, label: '家里的', timeoutMs: 90000 });
  assert.deepEqual(s.audits, [{ action: 'ai.model.changed', id: home.id, detail: 'label,timeoutMs' }]);
  // Said as it already was: nothing is written, and nothing is said.
  s.store.update(home.id, { label: '家里的' }, { audit: s.audit });
  assert.equal(s.audits.length, 1);
  const gone = refusalOf(() => s.store.update('no-such-model', { label: 'x' }));
  assert.deepEqual(said(gone), [true, 404, 'not found']);
  const both = refusalOf(() => s.store.update(home.id, { apiKey: NEW_GLM_KEY, clearKey: true }));
  assert.deepEqual(said(both), [true, 400, 'invalid request']);
  const nothing = refusalOf(() => s.store.update(home.id, {}));
  assert.deepEqual(said(nothing), [true, 400, 'invalid request']);
  // What is not the thing it should be is an invalid request, whatever it is.
  for (const patch of [{ clearKey: false }, { clearKey: 'yes' }, { clearKey: 1 }, { purposes: { summarize: true } }, { enabled: 1 }, { timeoutMs: 999 }, { label: 'x'.repeat(41) }, { apiKey: 5 }]) {
    assert.deepEqual(said(refusalOf(() => s.store.update(home.id, patch))), [true, 400, 'invalid request'], JSON.stringify(patch));
  }
  assert.equal(s.file().ai.apiKey, GLM_KEY, 'and nothing was written for any of them');
  // Whether it is on, and what it serves, are part of what may change.
  const off = s.store.update(home.id, { enabled: false, purposes: { ask: false } }, { audit: s.audit });
  assert.deepEqual([off.enabled, off.purposes, s.audits.at(-1)], [false, { extract: true, ask: false }, { action: 'ai.model.changed', id: home.id, detail: 'enabled,purposes' }]);
  // A model that serves nothing is not a model.
  const none = refusalOf(() => s.store.update(home.id, { purposes: { extract: false } }));
  assert.deepEqual(said(none), [true, 400, 'invalid request']);
});

test('a key given from the page goes under its host: the one model’s host into ai.apiKey, another into ai.apiKeys; one host keeps one slot, and the rest of the file is as it was', () => {
  const s = setup('keys');
  const [home, glm] = s.store.list().models;
  const second = s.store.add({ ...NEW, apiKey: SECOND_KEY });
  assert.deepEqual(s.file(), { mail: { clientPassword: MAIL_PASSWORD }, ai: { apiKey: GLM_KEY, apiKeys: { 'home.example': HOME_KEY, 'second.example': SECOND_KEY } } });
  assert.deepEqual([s.store.hasKey(second), s.store.hasKey(home), s.store.hasKey(glm)], [true, true, true]);
  assert.equal([JSON.stringify(s.store.list()), JSON.stringify(second), JSON.stringify(s.audits)].join(' ').includes(SECOND_KEY), false, 'a key is in no answer of the list');
  assert.equal(s.audits.length, 0, 'adding is said once, by the caller that asked for it');
  // The one model's host: the key goes where the start reads the one key from, and an entry left under the addresses for
  // the same host (in any writing of it) comes out, so that one host has one key. What another program put into the
  // file since the start is found from this write on, and what it took out is gone.
  writeFileSync(s.secretsFile, JSON.stringify({ ...s.file(), ai: { apiKey: 'a-key-that-was-there-before', apiKeys: { 'OPEN.BIGMODEL.EXAMPLE': 'an-older-key-of-the-same-host', 'fourth.example': 'a-key-put-in-by-a-script' } } }));
  s.store.update(glm.id, { apiKey: NEW_GLM_KEY }, { audit: s.audit });
  assert.deepEqual(s.file(), { mail: { clientPassword: MAIL_PASSWORD }, ai: { apiKey: NEW_GLM_KEY, apiKeys: { 'fourth.example': 'a-key-put-in-by-a-script' } } });
  assert.deepEqual(s.audits, [{ action: 'ai.model.changed', id: glm.id, detail: 'key' }]);
  assert.deepEqual([s.store.hasKey(second), s.store.hasKey(home)], [false, false], 'taken out of the file by another program, and not put back from what was read at the start');
  const fourth = s.store.add({ ...NEW, baseUrl: 'https://fourth.example' });
  assert.equal(s.store.hasKey(fourth), true);
});

test('to clear a key is to take its entry out, never to write a blank or a null: the file still passes what the start reads', () => {
  const s = setup('clear');
  const second = s.store.add({ ...NEW, apiKey: SECOND_KEY });
  const home = s.store.list().models[0];
  s.store.update(second.id, { clearKey: true }, { audit: s.audit });
  assert.deepEqual(s.file().ai, { apiKey: GLM_KEY, apiKeys: { 'home.example': HOME_KEY } });
  assert.equal(JSON.stringify(s.file()).includes('null') || JSON.stringify(s.file()).includes('""'), false);
  assert.doesNotThrow(() => checkSecrets(s.file()));
  assert.deepEqual([s.store.hasKey(second), s.audits], [false, [{ action: 'ai.model.changed', id: second.id, detail: 'key' }]]);
  // The one that was there from the start can be cleared too, and the last entry under the addresses goes with the last key.
  s.store.update(home.id, { clearKey: true });
  assert.deepEqual(s.file().ai, { apiKey: GLM_KEY });
});

test('the file is read again from disk before it is written: a password changed by a script while the workbench ran is not put back', () => {
  const s = setup('disk-first');
  const glm = s.store.list().models[1];
  const setByAScript = 'a-password-a-script-wrote-since-the-start';
  writeFileSync(s.secretsFile, JSON.stringify({ ...s.file(), mail: { clientPassword: setByAScript } }));
  s.store.update(glm.id, { apiKey: NEW_GLM_KEY });
  assert.deepEqual([s.file().mail.clientPassword, s.file().ai.apiKey, s.locked.length], [setByAScript, NEW_GLM_KEY, 1], 'written once, through the slot');
});

test('a file that cannot be read as the start would read it keeps the key out: secrets not written, and the file and the list are as they were', () => {
  for (const [name, content] of [['broken-json', '{ "ai": '], ['not-an-object', '[1, 2]'], ['the-keys-not-an-object', JSON.stringify({ ai: [GLM_KEY, HOME_KEY] })], ['a-blank-where-a-key-goes', JSON.stringify({ ai: { apiKey: GLM_KEY, apiKeys: { 'home.example': null } } })], ['a-password-of-the-wrong-kind', JSON.stringify({ mail: { clientPassword: 5 }, ai: { apiKey: GLM_KEY } })]]) {
    const s = setup(`file-${name}`);
    writeFileSync(s.secretsFile, content);
    const glm = s.store.list().models[1];
    const refusal = refusalOf(() => s.store.update(glm.id, { apiKey: NEW_GLM_KEY }, { audit: s.audit }));
    assert.deepEqual(said(refusal), [true, 500, 'secrets not written'], name);
    assert.equal([String(refusal?.message), JSON.stringify(refusal)].join(' ').includes(NEW_GLM_KEY), false);
    assert.deepEqual([readFileSync(s.secretsFile, 'utf8'), s.store.list().source, s.stored(), s.audits.length, s.locked.length], [content, 'file', null, 0, 0], name);
  }
});

test('a `.new` slot left behind by a write that did not finish is not touched: secrets not written', () => {
  const s = setup('slot');
  const slot = `${s.secretsFile}.new`;
  writeFileSync(slot, 'half of a file');
  const before = readFileSync(s.secretsFile);
  const glm = s.store.list().models[1];
  const refusal = refusalOf(() => s.store.update(glm.id, { apiKey: NEW_GLM_KEY }));
  assert.deepEqual(said(refusal), [true, 500, 'secrets not written']);
  assert.deepEqual([readFileSync(slot, 'utf8'), readFileSync(s.secretsFile).equals(before), s.stored(), s.locked.length], ['half of a file', true, null, 0]);
  // Seen in review (2026-12-22): from the second time on, the log could not tell that it was the slot. Now it says so, and how much the slot holds (no bytes: one the workbench itself left when it could not restrict the file).
  assert.equal(refusal.cause instanceof Error, true);
  assert.equal(refusal.cause.message, 'the slot of the secrets file is already there (14 bytes)');
  writeFileSync(slot, '');
  assert.match(String(refusalOf(() => s.store.update(glm.id, { apiKey: NEW_GLM_KEY })).cause.message), /\(0 bytes\)/);
});

test('the last model is not removed: last model; removing another is said by its id', () => {
  const s = setup('last');
  const [home, glm] = s.store.list().models;
  s.store.remove(home.id, { audit: s.audit });
  assert.deepEqual([s.store.list().models.map((one) => one.id), s.audits], [[glm.id], [{ action: 'ai.model.removed', id: home.id, detail: '' }]]);
  const last = refusalOf(() => s.store.remove(glm.id));
  assert.deepEqual(said(last), [true, 409, 'last model']);
  const gone = refusalOf(() => s.store.remove('no-such-model'));
  assert.deepEqual(said(gone), [true, 404, 'not found']);
});

test('move puts a model before another, or at the end; ids do not change', () => {
  const s = setup('move');
  const [home, glm] = s.ids();
  s.store.move(glm, home, { audit: s.audit });
  assert.deepEqual(s.ids(), [glm, home]);
  s.store.move(glm, null, { audit: s.audit });
  assert.deepEqual(s.ids(), [home, glm]);
  assert.deepEqual(s.audits, [{ action: 'ai.model.moved', id: glm, detail: `before ${home}` }, { action: 'ai.model.moved', id: glm, detail: 'last' }]);
  const nowhere = refusalOf(() => s.store.move(home, 'no-such-model'));
  assert.deepEqual(said(nowhere), [true, 404, 'not found']);
  // Nor before itself, nor a model that is not there: the list is as it was.
  assert.deepEqual([said(refusalOf(() => s.store.move(home, home))), said(refusalOf(() => s.store.move('no-such-model', null))), s.ids()], [[true, 404, 'not found'], [true, 404, 'not found'], [home, glm]]);
});

test('two models with one name at two hosts are two models, with two ids that are the same at every start', () => {
  const s = setup('ids');
  const twin = { baseUrl: 'https://other.example/v1', model: GLM.model, apiStyle: 'openai', timeoutMs: 30000, maxTokens: 2048 };
  const config = { ai: { ...s.config.ai, askedFirst: [twin, ...s.config.ai.askedFirst] } };
  const ids = s.made({ config }).list().models.map((one) => one.id);
  assert.deepEqual([ids.length, new Set(ids).size, s.made({ config }).list().models.map((one) => one.id)], [3, 3, ids]);
});

test('two first changes one after the other both stand', () => {
  const s = setup('two-first');
  const one = s.store.add(NEW);
  const two = s.store.add({ ...NEW, baseUrl: 'https://third.example' });
  assert.deepEqual(s.store.list().models.map((model) => model.baseUrl), ['https://home.example', GLM.baseUrl, 'https://second.example', 'https://third.example']);
  assert.deepEqual([one.id === two.id, s.store.list().source], [false, 'page']);
});

test('steps hold the models that are on, have a key and serve the purpose asked, in their order, and each is asked with the key of its own host and no other', async () => {
  const s = setup('steps');
  const [home, glm] = s.store.list().models;
  const second = s.store.add({ ...NEW, apiKey: SECOND_KEY });
  s.store.update(home.id, { enabled: false });
  const steps = s.store.steps('extract');
  assert.deepEqual(steps.map((step) => step.id), [glm.id, second.id]);
  for (const step of steps) await step.ask({ system: 'S', user: 'U' });
  assert.deepEqual(s.requests.map(({ url, init }) => [url, init.headers['x-api-key'], init.headers.authorization]), [
    [`${GLM.baseUrl}/v1/messages`, GLM_KEY, undefined],
    ['https://second.example/v1/chat/completions', undefined, `Bearer ${SECOND_KEY}`],
  ]);
  assert.equal([JSON.stringify(steps), JSON.stringify(s.store.list())].join(' ').includes('a-made-up'), false);
  // What a model serves decides where it is a step; a model that is off is nowhere.
  s.store.update(second.id, { purposes: { extract: false } });
  assert.deepEqual([s.store.steps('extract').map((step) => step.id), s.store.steps('ask').map((step) => step.id)], [[glm.id], [glm.id, second.id]]);
  // With the key of the last one that could be asked taken out, nothing is a step.
  s.store.update(glm.id, { clearKey: true });
  assert.deepEqual([s.store.steps('extract').map((step) => step.id), s.store.steps('ask').map((step) => step.id)], [[], [second.id]]);
});

test('the client of one model is that model alone, on or off, asked with the key of its own host and a wait and a size of the call’s own; one without a key has none: no key', async () => {
  const s = setup('client');
  const [home, glm] = s.store.list().models;
  s.store.update(home.id, { enabled: false });
  const client = s.store.client(home.id, { timeoutMs: 15000, maxTokens: 64, plain: true });
  await client.ask({ system: '这是一次连通测试。', user: '请只回答两个字：收到' });
  assert.deepEqual(s.requests.map(({ url, init }) => [url, init.headers.authorization, init.headers['x-api-key'], JSON.parse(init.body).max_tokens, init.redirect]), [['https://home.example/v1/chat/completions', `Bearer ${HOME_KEY}`, undefined, 64, 'error']]);
  // It is that model, asked plainly: the sentence as given, and nothing of the finding's instruction added.
  assert.deepEqual([JSON.parse(s.requests[0].init.body).model, JSON.parse(s.requests[0].init.body).messages[0].content], ['Qwen4-made-up', '这是一次连通测试。']);
  // Without a key there is no client to make.
  s.store.update(glm.id, { clearKey: true });
  const refusal = refusalOf(() => s.store.client(glm.id, {}));
  assert.deepEqual(said(refusal), [true, 409, 'no key']);
  const gone = refusalOf(() => s.store.client('no-such-model', {}));
  assert.deepEqual(said(gone), [true, 404, 'not found']);
  assert.equal(s.requests.length, 1, 'making a client asks nothing');
});

test('a stored row is given out as a model and nothing more: a field that is not a model’s is not read back, whatever it holds', () => {
  const s = setup('stored-foreign');
  const kept = s.store.list().models;
  // A row as an older hand or a slip might have left it, with something of a key in it.
  s.db.prepare("INSERT INTO settings (key, value) VALUES ('ai.models', ?)").run(JSON.stringify(kept.map((one) => ({ ...one, apiKey: SECOND_KEY, note: 'kept by a slip' }))));
  const out = s.store.list();
  assert.deepEqual([out.source, out.models], ['page', kept]);
  assert.equal([JSON.stringify(out), JSON.stringify(s.store.entry(kept[0].id)), JSON.stringify(s.store.steps('extract').map((one) => one.id))].join(' ').includes(SECOND_KEY), false);
});

test('the purposes are changed one by one: one sent is turned and the other stays as it was; a model that would serve nothing is an invalid request', () => {
  const s = setup('purposes');
  const home = s.store.list().models[0].id;
  const all = s.store.list().models.map((one) => one.id);
  assert.deepEqual(s.store.update(home, { purposes: { extract: false } }).purposes, { extract: false, ask: true });
  assert.deepEqual([s.store.steps('extract').map((one) => one.id), s.store.steps('ask').map((one) => one.id)], [all.slice(1), all], 'not asked for the finding any more, and still for questions');
  assert.deepEqual(s.store.update(home, { purposes: { ask: true } }).purposes, { extract: false, ask: true }, 'sending what is already so changes nothing');
  assert.equal(said(refusalOf(() => s.store.update(home, { purposes: { ask: false } }))).slice(1).join(' '), '400 invalid request');
  assert.equal(said(refusalOf(() => s.store.add({ ...NEW, baseUrl: 'https://fifth.example', purposes: { extract: false } })))[2], 'invalid request', 'a model is not given its purposes when it is added: it serves both');
});

test('a short key held is not looked for in a name: it would be found in any', () => {
  const s = setup('short-key');
  const store = s.made({ config: { ai: { ...s.config.ai, apiKey: 'en', apiKeys: new Map() } } });
  const added = store.add(NEW);
  assert.deepEqual([added.label, added.model, store.hasKey(added)], ['备用', 'qwen-made-up', false], 'the name has the key in it, and is a name all the same');
});

test('a change that is refused leaves no key behind: a key is written only after everything that could be refused was', () => {
  const s = setup('refused-key');
  for (let n = 0; n < 6; n += 1) s.store.add({ ...NEW, baseUrl: `https://host${n}.example`, model: `m${n}` });
  assert.equal(s.store.list().models.length, 8);
  const before = s.file();
  assert.equal(said(refusalOf(() => s.store.add({ ...NEW, baseUrl: 'https://ninth.example', model: 'm9', apiKey: SECOND_KEY })))[2], 'invalid request', 'a ninth model');
  assert.deepEqual([s.file(), s.store.list().models.length, s.stored().includes('ninth.example')], [before, 8, false]);
});

test('a key given for a host written in capitals goes under that host in lower case: one host, one slot', () => {
  const s = setup('capitals');
  const added = s.store.add({ ...NEW, baseUrl: 'https://SECOND.example', apiKey: SECOND_KEY });
  assert.deepEqual([s.file().ai.apiKeys, s.store.list().models.find((one) => one.id === added.id).baseUrl, s.store.hasKey(added)], [{ 'home.example': HOME_KEY, 'second.example': SECOND_KEY }, 'https://SECOND.example', true]);
});

test('the mail password is never taken for the name or the label of a model either: it lies in the same file as the keys', () => {
  const s = setup('mail-password');
  const store = s.made({ config: { ...s.config, mail: { clientPassword: MAIL_PASSWORD } } });
  for (const input of [{ ...NEW, label: MAIL_PASSWORD }, { ...NEW, model: MAIL_PASSWORD }, { ...NEW, label: `key ${MAIL_PASSWORD}` }]) {
    assert.equal(said(refusalOf(() => store.add(input)))[2], 'invalid request');
  }
  const home = store.list().models[0].id;
  assert.equal(said(refusalOf(() => store.update(home, { label: MAIL_PASSWORD })))[2], 'invalid request');
  assert.equal(s.stored(), null, 'nothing was kept');
});

test('a stored list with an entry that is not whole is as good as none: nothing is thrown, the file’s list is read, and the next change writes over it', () => {
  const s = setup('stored-half');
  const whole = s.store.list().models[0];
  // Each was put there by hand (the workbench writes whole entries only): an entry with an id and nothing else, one whose purposes are a null, one with nothing but an id and empty purposes, and one such among whole ones.
  for (const stored of ['[{"id":"abc"}]', '[{"id":"abc","purposes":null}]', JSON.stringify([whole, { id: 'abc' }]), JSON.stringify([{ id: 'abc', purposes: {} }, whole])]) {
    s.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('ai.models', ?)").run(stored);
    assert.deepEqual([s.store.list().source, s.store.list().models.length], ['file', 2], stored);
    // What the finding of to-dos asks before every batch does not throw either.
    assert.equal(s.store.steps('extract').length, 2, stored);
  }
  // The next change writes over what was there.
  s.store.add(NEW, { audit: s.audit });
  assert.deepEqual([s.store.list().source, JSON.parse(s.stored()).map((one) => one.model)], ['page', ['Qwen4-made-up', 'glm-5.4', 'qwen-made-up']]);
});

test('the file’s list is made as the page keeps it: the name without the room around it, and a label no longer than forty characters, so that the first change is not refused', () => {
  const s = setup('file-whole');
  const LONG = 'a-made-up-model-name-that-goes-on-past-forty-characters';
  const config = { ...s.config, ai: { ...s.config.ai, askedFirst: [{ ...HOME, model: `  ${LONG}  ` }, { ...NEW, model: '  Qwen-made-up  ', baseUrl: 'https://fourth.example' }] } };
  const store = s.made({ config });
  const [first, second, glm] = store.list().models;
  assert.deepEqual([first.model, first.label, [...first.label].length], [LONG, [...LONG].slice(0, 40).join(''), 40]);
  assert.deepEqual([second.model, second.label], ['Qwen-made-up', 'Qwen-made-up']);
  // The first change is not refused, and what it writes is whole.
  store.move(first.id, null, { audit: s.audit });
  assert.deepEqual([store.list().source, store.list().models.map((one) => one.id), JSON.parse(s.stored()).map((one) => one.label)], ['page', [second.id, glm.id, first.id], ['Qwen-made-up', 'glm-5.4', [...LONG].slice(0, 40).join('')]]);
  // A later start reads the same list, and asks a model by the name without the room (one at a host without a key is not asked).
  assert.deepEqual(s.made({ config }).list(), store.list());
  assert.deepEqual(store.steps('extract').map((one) => one.model), ['glm-5.4', LONG]);
});

test('with a key for the model asked first and none for the one model, the first is what is asked and the finding is not off; the file as it stands is one the start reads', () => {
  const s = setup('home-key-only');
  const [home, glm] = s.store.list().models;
  s.store.update(glm.id, { clearKey: true }, { audit: s.audit });
  // The one key is taken out of the file, and what is read again as the start reads it finds none.
  assert.doesNotThrow(() => checkSecrets(s.file()));
  const again = s.made({ config: { ...s.config, ai: { ...s.config.ai, apiKey: '' } } });
  assert.deepEqual([again.hasKey(again.entry(glm.id)), again.hasKey(again.entry(home.id))], [false, true]);
  assert.deepEqual(again.steps('extract').map((one) => one.id), [home.id]);
});

test('the asking is plain: a call of that purpose carries no word of the finding, and what is given for one call reaches every step (2026-12-22)', async () => {
  const s = setup('ask-is-plain');
  await s.store.steps('ask')[0].ask({ system: 'S', user: 'U' });
  await s.store.steps('extract')[0].ask({ system: 'S', user: 'U' });
  await s.store.steps('ask', { maxTokens: 500, temperature: 0.2 })[0].ask({ system: 'S', user: 'U' });
  const bodies = s.requests.map((one) => JSON.parse(one.init.body));
  const basis = bodies.map((one) => String(one.messages?.[0]?.content ?? '').includes('`basis` 必须逐字保留'));
  assert.deepEqual(basis, [false, true, false]);
  assert.deepEqual([bodies[0].max_tokens, bodies[2].max_tokens, bodies[2].temperature, bodies[0].temperature, bodies[1].temperature], [4096, 500, 0.2, undefined, undefined]);
});

test('whether a text holds a key the workbench holds: each key and the mail password, whole and as written; not a part of one, not another writing of it, not nothing', () => {
  const s = setup('contains-key');
  // A key given from the page for another host is held too, from the moment it is written; so is the mail password.
  const store = s.made({ config: { ...s.config, mail: { clientPassword: MAIL_PASSWORD } } });
  store.add({ ...NEW, apiKey: SECOND_KEY });
  for (const key of [GLM_KEY, HOME_KEY, SECOND_KEY, MAIL_PASSWORD]) {
    assert.deepEqual([store.containsKey(`帮我看看 ${key} 对不对`), store.containsKey(key), store.containsKey(`${key}${key}`)], [true, true, true], key);
  }
  for (const text of [undefined, null, '', '一句话', 5, GLM_KEY.slice(1), GLM_KEY.slice(0, -1), 'made-up-glm', GLM_KEY.toUpperCase(), 'a-made', 'glm-key', '帮我看看这个对不对']) {
    assert.equal(store.containsKey(text), false, String(text));
  }
});

test('a model whose size is not set is limited to nothing (2026-12-28): said by the file, by an addition, or by a change on the page', async () => {
  const s = setup('no-size');
  // The file: nothing is said of the size of the one model nor of the one asked first.
  const fromFile = s.made({ config: { ai: { ...s.config.ai, maxTokens: undefined, askedFirst: [{ baseUrl: 'https://first.example', model: 'q-made-up', apiStyle: 'openai', timeoutMs: 30000 }] } } });
  assert.deepEqual(fromFile.list().models.map((one) => one.maxTokens), [null, null]);
  // Added on the page without a size, and with null for one: either way the model has none.
  const { maxTokens, ...bare } = NEW;
  void maxTokens;
  assert.deepEqual([s.store.add(bare).maxTokens, s.store.add({ ...NEW, baseUrl: 'https://third.example', maxTokens: null }).maxTokens], [null, null]);
  // Taken off a model by a change, and said of in the audit as any change is.
  const home = s.store.list().models.find((one) => one.baseUrl === HOME.baseUrl);
  s.store.update(home.id, { maxTokens: null }, { audit: s.audit });
  assert.deepEqual([s.store.list().models.find((one) => one.id === home.id).maxTokens, s.audits.at(-1)], [null, { action: 'ai.model.changed', id: home.id, detail: 'maxTokens' }]);
  // What is not a size is refused as before: under a thousand and twenty-four, a nought, or a number in quotes.
  for (const bad of [1023, 0, '2048']) {
    assert.deepEqual([said(refusalOf(() => s.store.update(home.id, { maxTokens: bad }))), said(refusalOf(() => s.store.add({ ...bare, baseUrl: 'https://fourth.example', maxTokens: bad })))], [[true, 400, 'invalid request'], [true, 400, 'invalid request']]);
  }
  assert.equal(s.store.list().models.find((one) => one.id === home.id).maxTokens, null);
  // A model that has no size is asked for the most any model is known to allow.
  await s.store.client(home.id, { plain: true }).ask({ system: 'S', user: 'U' });
  assert.equal(JSON.parse(s.requests.at(-1).init.body).max_tokens, MOST_OUTPUT_TOKENS);
});
