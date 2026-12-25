import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DEFAULT_FORMAT } from '../../src/ask/summary.js';
import { ASK_RANGES, AskRefusal, DEFAULT_ASK_SETTINGS, MOST_FORMAT_CHARACTERS, MOST_NOTE_CHARACTERS, MOST_QUESTION_CHARACTERS, MOST_THREADS, MOST_TURNS, createAskStore } from '../../src/ask/store.js';
import { migrated } from '../helpers.js';

/**
 * What the asking page keeps of what was asked (2026-12-22): the settings of the page, a question and its turns, the
 * history, what was never finished, and today's count. Nothing here is real, and no model is spoken to.
 */

const NOW = 1_700_000_000_000;
const DAY_START = NOW - 3_600_000;
const ASKED = { kind: 'lookup', channel: 'all', span: 'all' };

function kept(t) {
  const db = migrated();
  t.after(() => db.close());
  const notes = [];
  /** The audit as a route hands it over: it notes what was done, to what, and of what. */
  const audit = (action, target, detail) => notes.push({ action, target, detail });
  return { db, notes, audit, store: createAskStore(db) };
}

test('the settings are the defaults until they are changed, and a row that cannot be read is as good as none', (t) => {
  const { db, notes, audit, store } = kept(t);
  assert.deepEqual(DEFAULT_ASK_SETTINGS, { dailyAsks: 50, dailyTokens: 500_000, format: DEFAULT_FORMAT });
  assert.deepEqual(ASK_RANGES, { dailyAsks: [1, 200], dailyTokens: [50_000, 2_000_000] });
  assert.deepEqual(store.settings(), DEFAULT_ASK_SETTINGS);
  const put = (value) => db.prepare("INSERT INTO settings (key, value) VALUES ('ask.settings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(value);
  // Not a JSON text; a value out of its range (each of the three); one of the three missing; not an object.
  for (const bad of ['{', '{"dailyAsks": 0}', '{"dailyAsks": 5, "dailyTokens": 10, "format": "x"}', '{"dailyAsks": 201, "dailyTokens": 500000, "format": "四段。"}', '{"dailyAsks": 20, "dailyTokens": 500000, "format": "x".repeat(501)}', '{"dailyAsks": 20}', '{"dailyAsks": 20, "dailyTokens": 500000, "format": 7}', '"text"', 'null', '[1]']) {
    put(bad);
    assert.deepEqual(store.settings(), DEFAULT_ASK_SETTINGS, bad);
  }
  assert.deepEqual(store.setSettings({ dailyAsks: 20 }, { audit }), { dailyAsks: 20, dailyTokens: 500_000, format: DEFAULT_FORMAT });
  // What was changed is in the database: another store reads it, and nothing else of the settings moved.
  assert.deepEqual(createAskStore(db).settings(), { dailyAsks: 20, dailyTokens: 500_000, format: DEFAULT_FORMAT });
  assert.deepEqual(notes, [{ action: 'ask.settings', target: '', detail: 'dailyAsks' }]);
  const format = '三段：完成、在做、需要协调。每段三条，不超过 300 字。';
  assert.deepEqual(store.setSettings({ dailyAsks: 20, format }, { audit }), { dailyAsks: 20, dailyTokens: 500_000, format });
  // The audit says which of the settings were changed, and never their values.
  assert.deepEqual(notes.at(-1), { action: 'ask.settings', target: '', detail: 'dailyAsks format' });
  assert.equal(db.prepare("SELECT count(*) AS n FROM settings WHERE key = 'ask.settings'").get().n, 1);
  // A format may run over more lines than one, as a page's box writes them.
  assert.equal(store.setSettings({ format: '四段：\r\n完成、在做、\r需要协调。' }).format, '四段：\n完成、在做、\n需要协调。');
  assert.equal(MOST_FORMAT_CHARACTERS, 500);
});

test('what is out of range is refused, and nothing is written', (t) => {
  const { db, notes, audit, store } = kept(t);
  store.setSettings({ dailyAsks: 20 }, { audit });
  notes.length = 0;
  const before = db.prepare("SELECT value FROM settings WHERE key = 'ask.settings'").get().value;
  for (const patch of [
    { dailyAsks: 0 }, { dailyAsks: 201 }, { dailyAsks: '20' }, { dailyAsks: 20.5 }, { dailyAsks: null }, { dailyAsks: Number.MAX_SAFE_INTEGER + 2 },
    { dailyTokens: 49_999 }, { dailyTokens: 2_000_001 }, { dailyTokens: '500000' },
    { format: 'x'.repeat(501) }, { format: '' }, { format: '   ' }, { format: 5 }, { format: null }, { format: '四段：\u0000' }, { format: '四段：\t完成' },
    { other: 1 }, { dailyAsks: 20, other: 1 }, {}, null, undefined, 'x', [], 20,
  ]) {
    assert.throws(
      () => store.setSettings(patch, { audit }),
      (err) => err instanceof AskRefusal && err.status === 400 && err.code === 'invalid request' && err.message === 'invalid request',
      Object.keys(patch ?? {}).join(',') || String(patch),
    );
  }
  assert.deepEqual(notes, []);
  assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'ask.settings'").get().value, before);
});

test('a thread and its turns', (t) => {
  const { store } = kept(t);
  const id = store.makeThread({ kind: 'lookup', title: '周编造让我发什么给他？', now: NOW });
  assert.equal(store.history()[0].turns, 0, 'a thread with no turn yet is in the history');
  const first = store.addTurn(id, { question: '周编造让我发什么给他？', request: ASKED, now: NOW + 5 });
  const second = store.addTurn(id, { question: '他后来又说了什么', request: { ...ASKED, retryOf: first }, now: NOW + 10 });
  assert.deepEqual([first, second].map(Number), [1, 2]);
  assert.deepEqual(store.turnsOf(id).map((one) => one.id), [first, second]);
  const empty = { answer: '', modelId: '', model: '', sources: null, searched: 0, error: '', inputTokens: 0, outputTokens: 0, tookMs: 0 };
  assert.deepEqual(store.turn(second), { id: second, threadId: id, at: NOW + 10, question: '他后来又说了什么', request: { ...ASKED, retryOf: first }, status: 'waiting', ...empty });
  assert.equal(store.turn(99), undefined);
  // Adding a turn moves its thread to the top: the time of the thread is the time of its last turn.
  assert.deepEqual(store.thread(id), { id, kind: 'lookup', title: '周编造让我发什么给他？', createdAt: NOW, updatedAt: NOW + 10 });
  assert.equal(store.thread(99), undefined);
  store.updateTurn(first, { status: 'done', answer: '巡检记录周五前发。[1]', modelId: 'abc123', model: '编造的模型', sources: { messages: [{ id: 7, cited: true }] }, searched: 3, inputTokens: 120, outputTokens: 30, tookMs: 1500 });
  store.updateTurn(second, { status: 'working' });
  assert.deepEqual(store.turn(first), {
    id: first, threadId: id, at: NOW + 5, question: '周编造让我发什么给他？', request: ASKED, status: 'done', answer: '巡检记录周五前发。[1]', modelId: 'abc123', model: '编造的模型',
    sources: { messages: [{ id: 7, cited: true }] }, searched: 3, error: '', inputTokens: 120, outputTokens: 30, tookMs: 1500,
  });
  assert.equal(store.turn(second).status, 'working');
  // A field the store does not keep is a fault of the program, said so.
  assert.throws(() => store.updateTurn(first, { answerd: 'x' }), TypeError);
  assert.throws(() => store.updateTurn(first, { id: 5 }), TypeError);
  assert.deepEqual(store.history(), [{ id, kind: 'lookup', title: '周编造让我发什么给他？', createdAt: NOW, updatedAt: NOW + 10, turns: 2, lastStatus: 'working' }]);
  // The last turn that was answered, for a revision.
  assert.equal(store.lastDone(id, 'lookup')?.id, first);
  assert.equal(store.lastDone(id, 'summary'), undefined);
  store.updateTurn(second, { status: 'done', answer: '后来说的是汇总好了。' });
  assert.equal(store.lastDone(id, 'lookup')?.id, second);
});

test('the history is the newest hundred, and older ones are had with before', (t) => {
  const { store } = kept(t);
  assert.equal(MOST_THREADS, 100);
  const ids = Array.from({ length: 105 }, (_, index) => store.makeThread({ kind: 'summary', title: `总结 ${index + 1}`, now: NOW + index }));
  const history = store.history();
  assert.equal(history.length, 100);
  assert.equal(history[0].id, ids[104]);
  assert.equal(history[0].title, '总结 105');
  assert.deepEqual(history.map((one) => one.id), ids.slice(5).reverse());
  // The rest: from the one before the last of the hundred.
  const older = store.history({ before: history[99].id });
  assert.deepEqual(older.map((one) => one.id), ids.slice(0, 5).reverse());
  assert.deepEqual(store.history({ before: ids[0] }), []);
  // Fewer at a time, as a page asks; and one that is not there ends the list.
  assert.deepEqual(store.history({ limit: 3 }).map((one) => one.id), ids.slice(102).reverse());
  assert.deepEqual(store.history({ before: 99_999 }), []);
  // Two that were last written to at the same moment: read page by page, neither is skipped and neither is had twice.
  const tie = [store.makeThread({ kind: 'lookup', title: '先', now: NOW + 1000 }), store.makeThread({ kind: 'lookup', title: '后', now: NOW + 1000 })];
  assert.deepEqual(store.history({ limit: 2 }).map((one) => one.id), tie.slice().reverse());
  // The second page begins right after each of them, whichever of the two it starts from.
  assert.deepEqual(store.history({ before: tie[0], limit: 2 }).map((one) => one.id), [ids[104], ids[103]]);
  assert.deepEqual(store.history({ before: tie[1], limit: 2 }).map((one) => one.id), [tie[0], ids[104]]);
});

test('removing a thread removes its turns', (t) => {
  const { db, store } = kept(t);
  const id = store.makeThread({ kind: 'lookup', title: '巡检记录', now: NOW });
  store.addTurn(id, { question: '巡检记录几号交', request: ASKED, now: NOW });
  store.addTurn(id, { question: '带照片吗', request: ASKED, now: NOW + 1 });
  const other = store.makeThread({ kind: 'summary', title: '本周总结', now: NOW });
  store.addTurn(other, { question: '', request: { kind: 'summary', since: '2026-12-14', until: '2026-12-17' }, now: NOW });
  assert.equal(store.removeThread(id), 2);
  assert.deepEqual(store.turnsOf(id), []);
  assert.equal(store.thread(id), undefined);
  assert.equal(db.prepare('SELECT count(*) AS n FROM ask_turns WHERE thread_id = ?').get(id).n, 0);
  // The other is as it was.
  assert.equal(store.turnsOf(other).length, 1);
  assert.equal(store.removeThread(id), 0);
  assert.equal(store.removeThread(99_999), 0);
});

test('removing a question is said of it, in the same breath as its rows go', (t) => {
  const { store } = kept(t);
  const notes = [];
  const audit = (action, target, detail) => notes.push({ action, target, detail });
  const id = store.makeThread({ kind: 'lookup', title: '巡检记录', now: NOW });
  store.addTurn(id, { question: '巡检记录几号交', request: ASKED, now: NOW });
  store.addTurn(id, { question: '带照片吗', request: ASKED, now: NOW + 1 });
  assert.equal(store.removeThread(id, { audit }), 2);
  // Said of by its number and by how many turns went: nothing of what was asked or answered.
  assert.deepEqual(notes, [{ action: 'ask.thread.removed', target: String(id), detail: '2' }]);
  // A question that is not there is not said of.
  assert.equal(store.removeThread(id, { audit }), 0);
  assert.equal(notes.length, 1);
  // What cannot be said of is not removed either.
  const other = store.makeThread({ kind: 'summary', title: '总结 12月17日', now: NOW });
  store.addTurn(other, { question: '', request: { kind: 'summary', since: '2026-12-17', until: '2026-12-17' }, now: NOW });
  assert.throws(() => store.removeThread(other, { audit: () => { throw new Error('the audit could not be written'); } }), /could not be written/u);
  assert.deepEqual([store.thread(other)?.id, store.turnsOf(other).length], [other, 1], 'the question and its turn are still there');
});

test('what was never finished', (t) => {
  const { store } = kept(t);
  const id = store.makeThread({ kind: 'lookup', title: '巡检记录', now: NOW });
  const turns = ['waiting', 'working', 'done', 'failed', 'waiting'].map((status, index) => {
    const turn = store.addTurn(id, { question: `第 ${index + 1} 问`, request: ASKED, now: NOW + index });
    if (status !== 'waiting') store.updateTurn(turn, { status, error: status === 'failed' ? 'failed' : '' });
    return turn;
  });
  assert.deepEqual(store.unfinished().map((one) => one.id), [turns[0], turns[1], turns[4]]);
  assert.equal(store.failUnfinished({ error: 'restarted', now: NOW + 100 }), 3);
  for (const index of [0, 1, 4]) assert.deepEqual([store.turn(turns[index]).status, store.turn(turns[index]).error, store.turn(turns[index]).at], ['failed', 'restarted', NOW + index], 'it keeps when it was asked');
  assert.deepEqual(store.unfinished(), []);
  assert.equal(store.failUnfinished({ error: 'restarted', now: NOW + 100 }), 0);
  assert.deepEqual([store.turn(turns[2]).status, store.turn(turns[3]).error], ['done', 'failed']);
});

test('today’s asks and tokens', (t) => {
  const { db, store } = kept(t);
  const id = store.makeThread({ kind: 'lookup', title: '巡检记录', now: NOW });
  const today = ['waiting', 'working', 'done', 'failed'].map((status, index) => {
    const turn = store.addTurn(id, { question: `第 ${index + 1} 问`, request: ASKED, now: DAY_START + index });
    if (status !== 'waiting') store.updateTurn(turn, { status });
    return turn;
  });
  const yesterday = store.addTurn(id, { question: '昨天的一问', request: ASKED, now: DAY_START - 1 });
  store.updateTurn(yesterday, { status: 'done' });
  // A failed one asks again and counts again.
  const again = store.addTurn(id, { question: '第 4 问', request: { ...ASKED, retryOf: today[3] }, now: DAY_START + 10 });
  assert.deepEqual([store.askedToday(DAY_START), store.askedToday(DAY_START + 2), store.askedToday(NOW + 1)], [4, 2, 0]);
  const job = (kind, status, at, inputTokens, outputTokens) =>
    db.prepare('INSERT INTO ai_jobs (kind, status, model, input_hash, input_tokens, output_tokens, at) VALUES (?, ?, \'编造的模型\', ?, ?, ?, ?)').run(kind, status, String(at), inputTokens, outputTokens, at);
  job('ask', 'ok', DAY_START, 1000, 200);
  job('ask', 'invalid', DAY_START + 1, 300, 5);
  job('ask', 'error', DAY_START + 2, 900, 0);
  job('extract', 'ok', DAY_START + 3, 50_000, 800);
  job('ask', 'ok', DAY_START - 1, 999_999, 999);
  assert.equal(store.tokensToday(DAY_START), 2405);
  assert.equal(store.tokensToday(DAY_START + 2), 900);
  assert.equal(store.tokensToday(NOW), 0);
  void [today, again];
});

test('the limits the page and the engine hold what is asked to', () => {
  assert.deepEqual([MOST_QUESTION_CHARACTERS, MOST_NOTE_CHARACTERS, MOST_TURNS], [500, 200, 30]);
});
