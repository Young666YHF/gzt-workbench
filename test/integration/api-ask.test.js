import test from 'node:test';
import assert from 'node:assert/strict';

import { FIXED_NOW } from '../fixtures/ask-corpus.mjs';
import { migrated } from '../helpers.js';
import { writeCorpus } from '../helpers/corpus.js';
import { hold, standIn, tick } from '../helpers/askChain.js';
import { boot, client, PASSPHRASE, setTestPassphrase } from '../helpers/app.js';
import { createModelStore } from '../../src/ai/models.js';
import { DEFAULT_FORMAT } from '../../src/ask/summary.js';
import { createAskEngine } from '../../src/ask/engine.js';
import { createAskStore } from '../../src/ask/store.js';

/**
 * The asking page over the API (2026-12-22), on the made-up corpus: six addresses, inside the session, the header and
 * the CSRF token, with a limit of their own. The engine is the real one over a chain that answers by a script; no
 * model is spoken to. Every key and password here is made up.
 */

const KEY = 'made-up-key-1234567890';
const MAIL_PASSWORD = 'a-made-up-mail-password';
const LOOKUP = { kind: 'lookup', channel: 'all', span: 'all' };
const SUMMARY = { kind: 'summary', since: '2026-12-14', until: '2026-12-17' };
const QUESTION = '周编造让我发什么给他？';
const ANSWER = '周编造要你把巡检记录在这周五下班前发给他，要带照片。[1]';
const PLAN = JSON.stringify({ searches: [{ words: '巡检记录' }] });
const PLACES = [
  ['get', '/api/ask'],
  ['get', '/api/ask/threads/1'],
  ['post', '/api/ask/threads'],
  ['post', '/api/ask/threads/1/turns'],
  ['delete', '/api/ask/threads/1'],
  ['patch', '/api/ask/settings'],
];

/** A workbench with the engine of the asking page over a chain that answers by `replies`, signed in. */
async function signedIn(t, { replies = [], ask: given } = {}) {
  const db = migrated();
  const written = writeCorpus(db);
  const store = createAskStore(db);
  const chain = standIn([{ id: 'abc123', replies }]);
  const logged = [];
  const said = (level) => (message, fields) => logged.push({ level, message, fields });
  const logger = { info: said('info'), warn: said('warn'), error: said('error') };
  const events = [];
  const hub = { publish: (event, data) => events.push({ event, data }), add: () => false, size: () => 0, close: () => {} };
  const ask = given ?? createAskEngine({ db, chain, store, logger, hub, now: () => FIXED_NOW, labelOf: (id) => `编造的 ${id}` });
  t.after(() => ask?.stop());
  // The list of the models is the real store, for the keys it holds: none is ever asked here.
  const models = {
    store: createModelStore({ db, config: { ai: { baseUrl: 'https://open.bigmodel.example/api/anthropic', model: 'glm-5.4', apiStyle: 'anthropic', apiKey: KEY, apiKeys: [] }, mail: { clientPassword: MAIL_PASSWORD } }, secretsFile: 'never-written-by-this-test.json' }),
    chain,
  };
  const { app } = await boot(t, { db, models, ask, logger, hub, now: () => FIXED_NOW });
  setTestPassphrase(db);
  const c = client(app);
  assert.equal((await c.post('/api/auth/login', { passphrase: PASSPHRASE, device: 'a test' })).statusCode, 200);
  /** Lets the event loop go until the engine answers nothing and waits for nothing. */
  const untilIdle = async () => {
    for (let index = 0; index < 500 && ask !== undefined && (ask.state().busy || ask.state().queued > 0); index += 1) await tick();
    await tick();
  };
  /** Asks for a lookup, waits for its answer, and gives the thread's id. */
  const threadAnswered = async (question = QUESTION, request = LOOKUP) => {
    const made = await c.post('/api/ask/threads', { request, question });
    assert.equal(made.statusCode, 202, made.body);
    await untilIdle();
    return made.json().thread.id;
  };
  const turns = () => Number(db.prepare('SELECT count(*) AS n FROM ask_turns').get().n);
  const audited = (action) => db.prepare('SELECT action, target, detail FROM audit_log WHERE action = ? ORDER BY id').all(action).map((row) => ({ ...row }));
  return { app, c, db, ...written, store, chain, ask, logged, events, untilIdle, threadAnswered, turns, audited };
}

test('without a session every address answers 401', async (t) => {
  const db = migrated();
  const ask = { ready: () => false };
  const { app } = await boot(t, { db, ask });
  const c = client(app);
  for (const [method, url] of PLACES) {
    const res = await c.send(method.toUpperCase(), url, method === 'get' ? undefined : '{}', { 'content-type': 'application/json', 'x-gzt': '1' });
    assert.equal(res.statusCode, 401, `${method} ${url}`);
  }
});

test('without the engine they answer 503', async (t) => {
  const db = migrated();
  const { app } = await boot(t, { db });
  setTestPassphrase(db);
  const c = client(app);
  await c.post('/api/auth/login', { passphrase: PASSPHRASE, device: 'a test' });
  for (const [method, url] of PLACES) {
    const res = await c.send(method.toUpperCase(), url, method === 'get' ? undefined : '{}', { 'content-type': 'application/json', 'x-gzt': '1', 'x-csrf-token': (await c.get('/api/auth/session')).json().csrfToken });
    assert.deepEqual([res.statusCode, res.json()], [503, { error: 'asking unavailable' }], `${method} ${url}`);
  }
});

test('a thread is begun and a turn is added, answered with its sources', async (t) => {
  const set = await signedIn(t, { replies: [{ text: PLAN }, { text: ANSWER }, { text: PLAN }, { text: '巡检记录周五前交。[1]' }] });
  const { c, idOf } = set;
  const made = await c.post('/api/ask/threads', { request: LOOKUP, question: QUESTION });
  assert.equal(made.statusCode, 202, made.body);
  const { thread, turn } = made.json();
  assert.deepEqual(thread, { id: 1, kind: 'lookup', title: QUESTION, createdAt: FIXED_NOW, updatedAt: FIXED_NOW });
  assert.deepEqual(
    { id: turn.id, threadId: turn.threadId, at: turn.at, question: turn.question, kind: turn.kind, status: turn.status, answer: turn.answer, parts: turn.parts, error: turn.error, ahead: turn.ahead },
    { id: 1, threadId: 1, at: FIXED_NOW, question: QUESTION, kind: 'lookup', status: 'waiting', answer: '', parts: [], error: '', ahead: 0 },
  );
  await set.untilIdle();
  const read = await c.get(`/api/ask/threads/${thread.id}`);
  assert.equal(read.statusCode, 200);
  const { thread: again, turns } = read.json();
  assert.deepEqual([again.id, again.updatedAt, turns.length], [1, FIXED_NOW, 1]);
  const done = turns[0];
  assert.deepEqual(
    { id: done.id, at: done.at, question: done.question, kind: done.kind, status: done.status, answer: done.answer, error: done.error, searched: done.searched, tookMs: done.tookMs, tokens: done.tokens, ahead: done.ahead },
    { id: 1, at: FIXED_NOW, question: QUESTION, kind: 'lookup', status: 'done', answer: ANSWER, error: '', searched: done.searched, tookMs: 0, tokens: 300, ahead: 0 },
  );
  // How many messages were sent for the answer: the hits and what stood beside them (2026-12-23: it was asserted against itself).
  assert.equal(done.searched, done.sources.messages.length + done.sources.around.length + done.sources.earlier.length);
  assert.ok(done.searched >= 2);
  // The answer as the page shows it: words and the numbers of its sources.
  assert.deepEqual(done.parts, [{ text: '周编造要你把巡检记录在这周五下班前发给他，要带照片。' }, { marks: [1] }]);
  assert.deepEqual([done.model, done.request, done.retryOf, done.unmarked], ['编造的 abc123', { kind: 'lookup', channel: 'all', span: 'all', words: [['巡检记录']], dates: null }, undefined, undefined]);
  // The sources, read as the messages stand now.
  const zhou = done.sources.messages.find((one) => one.id === idOf.get('Z01'));
  assert.deepEqual(zhou, {
    id: idOf.get('Z01'), kind: 'message', n: 1, cited: true, conversationId: set.conversationOf.get('zhou'), channel: 'wecom', conversationTitle: '周编造', convType: 'single', sender: '周编造',
    sentAt: new Date(2026, 11, 14, 10, 12).getTime(), text: '巡检记录记得这周五下班前发我一份，要带照片的那种。', revoked: false,
  });
  assert.deepEqual(Object.keys(done.sources).sort(), ['around', 'earlier', 'messages', 'none', 'todos']);
  // Each row says the number the answer cites it by, in the order the turn numbered what it sent: the messages, then the
  // to-dos, the first of them one past the last message (2026-12-23, found in review: the first was counted one low).
  assert.deepEqual(done.sources.messages.map((one) => one.n), [1, 2]);
  assert.ok(done.sources.around.every((one) => one.kind === 'message' && typeof one.of === 'number' && typeof one.cited === 'boolean' && typeof one.n === 'number' && one.n > 2));
  const firstToDo = 1 + done.sources.messages.length + done.sources.around.length + done.sources.earlier.length;
  assert.deepEqual(done.sources.todos.map((one) => one.n), done.sources.todos.map((one, at) => firstToDo + at));
  assert.deepEqual(done.sources.todos.find((one) => one.id === set.todoOf.get('T02')), {
    id: set.todoOf.get('T02'), kind: 'todo', n: firstToDo, cited: false, title: '巡检记录发周编造', status: 'active', dueText: '这周五下班前', assignee: '',
  });
  // A second turn in the same thread is added under it.
  const added = await c.post(`/api/ask/threads/${thread.id}/turns`, { question: '带照片吗', request: LOOKUP });
  assert.equal(added.statusCode, 202, added.body);
  assert.equal(added.json().turn.id, 2);
  await set.untilIdle();
  assert.deepEqual((await c.get(`/api/ask/threads/${thread.id}`)).json().turns.map((one) => [one.id, one.status, one.question]), [[1, 'done', QUESTION], [2, 'done', '带照片吗']]);
});

test('a source that was taken back is said so, with nothing of what it said', async (t) => {
  const set = await signedIn(t, { replies: [{ text: PLAN }, { text: ANSWER }] });
  const id = await set.threadAnswered();
  set.db.prepare("UPDATE messages SET is_revoked = 1, type = 'revoked', text = '' WHERE id = ?").run(set.idOf.get('Z01'));
  const { turns } = (await set.c.get(`/api/ask/threads/${id}`)).json();
  const zhou = turns[0].sources.messages.find((one) => one.id === set.idOf.get('Z01'));
  assert.deepEqual([zhou.revoked, zhou.text, zhou.cited, zhou.sender], [true, '', true, '周编造']);
  // A source that is gone altogether is left out.
  set.db.prepare('DELETE FROM messages WHERE id = ?').run(set.idOf.get('N8-3'));
  const { turns: again } = (await set.c.get(`/api/ask/threads/${id}`)).json();
  assert.ok(!again[0].sources.messages.some((one) => one.id === set.idOf.get('N8-3')));
});

test('the overview: the settings, today’s count, the queue, and the newest questions', async (t) => {
  const set = await signedIn(t, { replies: [{ text: PLAN }, { text: ANSWER }] });
  const id = await set.threadAnswered();
  const res = await set.c.get('/api/ask');
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['cache-control'], 'no-store');
  assert.deepEqual(res.json(), {
    settings: { dailyAsks: 50, dailyTokens: 500_000, format: DEFAULT_FORMAT },
    today: { asks: 1, tokens: 300 },
    ready: true,
    queue: { busy: false, queued: 0 },
    threads: [{ id, kind: 'lookup', title: QUESTION, updatedAt: FIXED_NOW, turns: 1, last: { status: 'done' } }],
    more: false,
  });
});

test('what is sent is held to its shape: an invalid request, and nothing written', async (t) => {
  const set = await signedIn(t, { replies: [{ text: PLAN }, { text: ANSWER }] });
  const { c } = set;
  const lookup = await set.threadAnswered();
  const summary = await set.threadAnswered('', SUMMARY);
  const before = set.turns();
  const threads = '/api/ask/threads';
  const bad = [
    // A channel that is not one, a span that is not a string, a question too long or not a string, none at all.
    [{ request: { kind: 'lookup', channel: 'Mail', span: 'all' }, question: 'x' }, threads],
    [{ request: { kind: 'lookup', channel: 'all', span: ['all'] }, question: 'x' }, threads],
    [{ request: { kind: 'lookup', channel: 'all', span: 'all' }, question: 'x'.repeat(501) }, threads],
    [{ request: { kind: 'lookup', channel: 'all', span: 'all' }, question: 5 }, threads],
    [{ request: { kind: 'lookup', channel: 'all', span: 'all' } }, threads],
    [{ request: { kind: 'lookup', channel: 'all' }, question: 'x' }, threads],
    [{ request: { kind: 'other' }, question: 'x' }, threads],
    [{ request: 'lookup', question: 'x' }, threads],
    [{ question: 'x' }, threads],
    [{ request: { kind: 'lookup', channel: 'all', span: 'all', words: ['巡检'] }, question: 'x' }, threads],
    // A time that is not of real days, that ends before it begins, or that is longer than sixty-two days.
    [{ request: { kind: 'summary', since: '2026-02-30', until: '2026-03-05' }, question: '' }, threads],
    [{ request: { kind: 'summary', since: '2026-12-10', until: '2026-12-05' }, question: '' }, threads],
    [{ request: { kind: 'summary', since: '2026-10-02', until: '2026-12-03' }, question: '' }, threads],
    [{ request: { kind: 'summary', since: 20261210, until: '2026-12-17' }, question: '' }, threads],
    [{ request: { kind: 'summary' }, question: '' }, threads],
    [{ request: { kind: 'summary', since: '2026-12-10', until: '2026-12-17' }, question: 'x'.repeat(201) }, threads],
    // A name the address does not take.
    [{ request: LOOKUP, question: 'x', other: 1 }, threads],
    // A turn of another kind than its thread's; a retry of nothing; a revision of a lookup.
    [{ question: 'x', request: SUMMARY }, `${threads}/${lookup}/turns`],
    [{ question: 'x', request: LOOKUP }, `${threads}/${summary}/turns`],
    [{ question: '再短一点', request: { kind: 'summary' }, retryOf: 'two' }, `${threads}/${summary}/turns`],
    [{ question: 'x', request: LOOKUP }, `${threads}/999999/turns`, 404],
    // The settings: nothing at all, out of range, a name that is not one of the three.
    [{}, '/api/ask/settings'],
    [{ dailyAsks: 0 }, '/api/ask/settings'],
    [{ dailyAsks: 20, other: 1 }, '/api/ask/settings'],
    [{ dailyTokens: '500000' }, '/api/ask/settings'],
    [{ format: 'x'.repeat(501) }, '/api/ask/settings'],
  ];
  for (const [body, url, status = 400] of bad) {
    const res = url === '/api/ask/settings' ? await c.patch(url, body) : await c.post(url, body);
    assert.deepEqual([res.statusCode, res.json(), url], [status, { error: status === 404 ? 'not found' : 'invalid request' }, url], JSON.stringify(body).slice(0, 80));
  }
  assert.equal(set.turns(), before, 'no turn was written');
  // What is whole is taken: a revision of a summary carries no time of its own, and sixty-two days are a time.
  const revision = await c.post(`${threads}/${summary}/turns`, { question: '再短一点', request: { kind: 'summary' } });
  assert.equal(revision.statusCode, 202, revision.body);
  await set.untilIdle();
  const longest = await c.post(threads, { request: { kind: 'summary', since: '2026-10-03', until: '2026-12-03' }, question: '' });
  assert.equal(longest.statusCode, 202, longest.body);
  await set.untilIdle();
});

test('an address that names a question that is not there says 404', async (t) => {
  const set = await signedIn(t, { replies: [] });
  assert.equal((await set.c.get('/api/ask/threads/999999')).statusCode, 404);
  assert.equal((await set.c.del('/api/ask/threads/999999')).statusCode, 404);
  assert.equal((await set.c.post('/api/ask/threads/999999/turns', { question: 'x', request: LOOKUP })).statusCode, 404);
});

test('a key pasted into what the page sends is refused, and never said again', async (t) => {
  const set = await signedIn(t, { replies: [{ text: PLAN }, { text: ANSWER }] });
  const { c } = set;
  for (const secret of [KEY, MAIL_PASSWORD]) {
    const res = await c.post('/api/ask/threads', { request: LOOKUP, question: `帮我看看 ${secret} 对不对` });
    assert.deepEqual([res.statusCode, res.json()], [400, { error: 'invalid request' }]);
    const note = await c.post('/api/ask/threads', { request: SUMMARY, question: `给 ${secret} 看` });
    assert.equal(note.statusCode, 400);
    const format = await c.patch('/api/ask/settings', { format: `四段，照 ${secret} 写。` });
    assert.equal(format.statusCode, 400);
  }
  assert.equal(set.turns(), 0);
  // A short word that happens to be part of a key is no key: the question is taken.
  assert.equal((await c.patch('/api/ask/settings', { format: '四段：完成、在做、下周计划、需要协调。提到 1234567890 也无妨。' })).statusCode, 200);
  const written = JSON.stringify(set.logged) + JSON.stringify(set.events) + JSON.stringify(set.audited('ask.settings'));
  assert.ok(!written.includes(KEY) && !written.includes(MAIL_PASSWORD));
});

test('refusals with a code', async (t) => {
  const held = hold();
  const set = await signedIn(t, { replies: [{ wait: held.wait, text: PLAN }, { text: ANSWER }, ...Array.from({ length: 5 }, () => [{ text: PLAN }, { text: ANSWER }]).flat()] });
  const { c, chain } = set;
  const first = await c.post('/api/ask/threads', { request: LOOKUP, question: QUESTION });
  await held.entered;
  // The thread is being answered; the queue takes five more; the sixth waits for none.
  const busy = await c.post(`/api/ask/threads/${first.json().thread.id}/turns`, { question: '带照片吗', request: LOOKUP });
  assert.deepEqual([busy.statusCode, busy.json()], [409, { error: 'ask busy' }]);
  for (let index = 0; index < 5; index += 1) assert.equal((await c.post('/api/ask/threads', { request: LOOKUP, question: QUESTION })).statusCode, 202);
  const full = await c.post('/api/ask/threads', { request: LOOKUP, question: QUESTION });
  assert.deepEqual([full.statusCode, full.json()], [409, { error: 'ask full' }]);
  const removing = await c.del(`/api/ask/threads/${first.json().thread.id}`);
  assert.deepEqual([removing.statusCode, removing.json()], [409, { error: 'ask busy' }]);
  const during = (await c.get('/api/ask')).json();
  assert.deepEqual([during.queue, during.threads[0].last, during.threads.find((one) => one.id === first.json().thread.id).last], [{ busy: true, queued: 5 }, { status: 'waiting' }, { status: 'working' }]);
  held.open();
  await set.untilIdle();
  // The day's turns: six were asked, and the allowance is set to six.
  assert.equal((await c.patch('/api/ask/settings', { dailyAsks: 6 })).statusCode, 200);
  const limited = await c.post('/api/ask/threads', { request: LOOKUP, question: QUESTION });
  assert.deepEqual([limited.statusCode, limited.json()], [409, { error: 'ask limit' }]);
  assert.equal((await c.patch('/api/ask/settings', { dailyAsks: 50 })).statusCode, 200);
  // The list has no model to ask.
  chain.setReady(false);
  const noModel = await c.post('/api/ask/threads', { request: LOOKUP, question: QUESTION });
  assert.deepEqual([noModel.statusCode, noModel.json()], [409, { error: 'ask no model' }]);
  assert.equal((await c.get('/api/ask')).json().ready, false);
});

test('removing a thread is audited, by its number and by how many turns went', async (t) => {
  const set = await signedIn(t, { replies: [{ text: PLAN }, { text: ANSWER }] });
  const id = await set.threadAnswered();
  const gone = await set.c.del(`/api/ask/threads/${id}`);
  assert.deepEqual([gone.statusCode, gone.json()], [200, {}]);
  assert.deepEqual(set.audited('ask.thread.removed'), [{ action: 'ask.thread.removed', target: String(id), detail: '1' }]);
  assert.equal((await set.c.get(`/api/ask/threads/${id}`)).statusCode, 404);
  assert.deepEqual((await set.c.get('/api/ask')).json().threads, []);
  // What is not there is not removed, and nothing is said of it.
  assert.equal((await set.c.del(`/api/ask/threads/${id}`)).statusCode, 404);
  assert.equal(set.audited('ask.thread.removed').length, 1);
});

test('the settings are changed as sent, and audited by the names of what changed', async (t) => {
  const set = await signedIn(t);
  const changed = await set.c.patch('/api/ask/settings', { dailyAsks: 20 });
  assert.equal(changed.statusCode, 200, changed.body);
  assert.deepEqual(changed.json(), { settings: { dailyAsks: 20, dailyTokens: 500_000, format: DEFAULT_FORMAT } });
  assert.deepEqual(set.audited('ask.settings'), [{ action: 'ask.settings', target: '', detail: 'dailyAsks' }]);
  // And read back with the overview.
  assert.equal((await set.c.get('/api/ask')).json().settings.dailyAsks, 20);
  const both = await set.c.patch('/api/ask/settings', { dailyAsks: 30, dailyTokens: 600_000, format: '三段。' });
  assert.deepEqual(both.json(), { settings: { dailyAsks: 30, dailyTokens: 600_000, format: '三段。' } });
  assert.equal(set.audited('ask.settings').at(-1).detail, 'dailyAsks dailyTokens format');
});

test('the events carry numbers alone', async (t) => {
  const set = await signedIn(t, { replies: [{ text: PLAN }, { text: ANSWER }, { text: '完成：核实了报表的合计数。[3]' }] });
  const lookup = await set.threadAnswered();
  await set.threadAnswered('', SUMMARY);
  await set.c.del(`/api/ask/threads/${lookup}`);
  const told = set.events.filter((one) => one.event === 'ask');
  // Three turns begun and three ended, and a question removed.
  assert.deepEqual(told.map((one) => [one.data.what, one.data.turn]), [['turn', 1], ['turn', 1], ['turn', 2], ['turn', 2], ['removed', undefined]]);
  for (const one of told) assert.deepEqual(Object.keys(one.data).sort(), one.data.turn === undefined ? ['thread', 'what'] : ['thread', 'turn', 'what']);
  assert.ok(!JSON.stringify(set.events).includes(QUESTION) && !JSON.stringify(set.events).includes('巡检记录') && !JSON.stringify(set.events).includes('核实了报表'));
});


test('a summary is read with its facts, each with what it points at as it stands now', async (t) => {
  const set = await signedIn(t, { replies: [{ text: '完成：核实了报表的合计数。[3]\n在做：提交整改报告。[9]\n下周计划：\n需要协调：' }] });
  const id = await set.threadAnswered('', SUMMARY);
  const { thread, turns } = (await set.c.get(`/api/ask/threads/${id}`)).json();
  assert.deepEqual([thread.kind, thread.title, turns.length], ['summary', '总结 12月14日到17日', 1]);
  const [turn] = turns;
  // The two headings at the end are shown as headings by the page: they are not lines left out.
  assert.deepEqual([turn.kind, turn.status, turn.request, turn.unmarked, turn.parts], ['summary', 'done', SUMMARY, 0, [{ text: '完成：核实了报表的合计数。' }, { marks: [3] }, { text: '\n在做：提交整改报告。' }, { marks: [9] }, { text: '\n下周计划：\n需要协调：' }]]);
  assert.deepEqual(turn.sources.cited, [3, 9]);
  assert.deepEqual([turn.sources.numbers.made, turn.sources.numbers.finished, turn.sources.numbers.open, turn.sources.numbers.overdue, turn.sources.numbers.givenDue], [8, 4, 7, 2, 1]);
  const fact = (n) => turn.sources.facts.find((one) => one.n === n);
  assert.deepEqual(fact(1), { n: 1, group: 'numbers', kind: 'numbers', id: null, cited: false });
  assert.deepEqual(fact(3), { n: 3, group: 'finished', kind: 'todo', id: set.todoOf.get('T05'), cited: true, title: '参加安全生产工作例会', status: 'done', dueText: '', assignee: '' });
  assert.deepEqual([fact(2).title, fact(2).status, fact(2).cited], ['整理巡检问题清单', 'done', false]);
  const sent = turn.sources.facts.find((one) => one.id === set.idOf.get('L06'));
  assert.deepEqual([sent.group, sent.kind, sent.cited, sent.conversationTitle, sent.text, sent.revoked], ['mine', 'message', false, '林远', '整改报告已发你邮箱，请查收。', false]);
  const answered = turn.sources.facts.find((one) => one.title === '汇总客户反馈问题清单');
  assert.deepEqual([answered.group, answered.kind, typeof answered.n, answered.assignee, answered.message.id, answered.message.kind, answered.message.text], ['answered', 'evidence', 'number', '周编造', set.idOf.get('Z03'), 'message', '汇总好了，已发你邮箱。']);
  // The other piece of work answered in the time, with the message its answer was in. Here the to-do's number and the
  // message's are not the same (for the one above they are, by chance: 11): the message is read by its own number.
  const other = turn.sources.facts.find((one) => one.group === 'answered' && one.title === '整理巡检问题清单');
  assert.deepEqual([other.kind, other.id, other.message.id, other.message.sender, other.message.revoked], ['evidence', set.todoOf.get('T13'), set.idOf.get('P12'), '吴编造', false]);
  assert.notEqual(Number(other.id), Number(other.message.id));
  assert.deepEqual(Object.keys(turn.sources.brought), ['finished', 'open', 'made', 'givenWaiting', 'answered', 'mine', 'toMe']);
});

test('the asking is limited on its own: thirty changes a minute; the two addresses the page reads by itself are not counted', async (t) => {
  const set = await signedIn(t);
  // For every turn the page is told of it reads the overview and the open question again: twice a turn, and once more
  // when it opens the question. An owner who asks a few questions in a minute is answered all the same.
  for (let index = 0; index < 60; index += 1) assert.equal((await set.c.get('/api/ask')).statusCode, 200, `the read ${index + 1}`);
  assert.equal((await set.c.get('/api/ask/threads/1')).statusCode, 404);
  // What changes something is counted: thirty questions begun in a minute (those the queue has no room for are refused
  // as busy, and counted all the same), and the thirty-first is not let in.
  for (let index = 0; index < 30; index += 1) {
    const made = await set.c.post('/api/ask/threads', { request: LOOKUP, question: QUESTION });
    assert.ok([202, 409].includes(made.statusCode), `the question ${index + 1}: ${made.statusCode}`);
  }
  const over = await set.c.post('/api/ask/threads', { request: LOOKUP, question: QUESTION });
  assert.equal(over.statusCode, 429);
  assert.equal(over.json().error, 'rate limited');
  assert.ok(over.json().retryAfterSec >= 1);
  // A read is answered all the same after it, and the limit of the asking is its own: another address too.
  assert.equal((await set.c.get('/api/ask')).statusCode, 200);
  assert.equal((await set.c.get('/api/auth/session')).statusCode, 200);
});

test('older questions are had with before, a hundred at a time', async (t) => {
  const set = await signedIn(t, { replies: [] });
  const { store } = set;
  const ids = Array.from({ length: 103 }, (_, index) => {
    const id = store.makeThread({ kind: 'summary', title: `总结 ${index + 1}`, now: FIXED_NOW + index });
    store.addTurn(id, { question: '', request: { kind: 'summary', since: '2026-12-14', until: '2026-12-17' }, now: FIXED_NOW + index });
    return id;
  });
  const first = (await set.c.get('/api/ask')).json();
  assert.deepEqual([first.threads.length, first.more, first.threads[0].id, first.threads.at(-1).id], [100, true, ids[102], ids[3]]);
  const rest = (await set.c.get(`/api/ask?before=${ids[3]}`)).json();
  assert.deepEqual([rest.threads.map((one) => one.id), rest.more, rest.threads[0].title, rest.threads[0].last], [[ids[2], ids[1], ids[0]], false, '总结 3', { status: 'waiting' }]);
  assert.deepEqual((await set.c.get('/api/ask?before=0')).statusCode, 400);
  assert.deepEqual((await set.c.get(`/api/ask?before=${ids[0]}`)).json().threads, []);
});

test('a lookup that says nothing but spaces is an invalid request, and nothing is written (2026-12-23)', async (t) => {
  // Found in review on 2026-12-23: the length was taken before any trim, so a request made by hand began a question with an empty title.
  const set = await signedIn(t, { replies: [{ text: PLAN }, { text: ANSWER }] });
  const id = await set.threadAnswered();
  const before = set.turns();
  for (const question of ['   ', '　\n\t', ' \u3000 ']) {
    for (const url of ['/api/ask/threads', `/api/ask/threads/${id}/turns`]) {
      const res = await set.c.post(url, { request: LOOKUP, question });
      assert.deepEqual([res.statusCode, res.json()], [400, { error: 'invalid request' }], JSON.stringify(question));
    }
  }
  // A note to a summary may be nothing at all, as before.
  const note = await set.c.post('/api/ask/threads', { request: SUMMARY, question: '   ' });
  assert.equal(note.statusCode, 202, note.body);
  assert.equal(set.turns(), before + 1);
});
