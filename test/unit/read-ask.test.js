import assert from 'node:assert/strict';
import { test } from 'node:test';

import { FIXED_NOW } from '../fixtures/ask-corpus.mjs';
import { migrated } from '../helpers.js';
import { writeCorpus } from '../helpers/corpus.js';
import { searchExpression, TooLongSearch } from '../../src/db/fts.js';
import { getMessage } from '../../src/server/read/messages.js';
import { askSearch, askSearchSql, askingExpression, askThread, namesAmong, OWN_COLUMNS, turnView, wordsOfMessage } from '../../src/server/read/ask.js';
import { createAskStore } from '../../src/ask/store.js';
import { askingScope } from '../../src/server/read/filters.js';
import { searchMessages } from '../../src/server/read/search.js';

/**
 * What the asking page reads itself (2026-12-22): the one scope of everything the workbench sends to a model, a search
 * of the index that names the columns a message speaks in, and what a message says from every place a search can find
 * it. All on the made-up corpus, at the fixed Thursday.
 */

const DAY = 86_400_000;
const HOUR = 3_600_000;
const ANY_TIME = Number.MAX_SAFE_INTEGER;
const ids = (found) => found.items.map((one) => one.message.id);

function corpus(t) {
  const db = migrated();
  const written = writeCorpus(db);
  t.after(() => db.close());
  const one = (key) => getMessage(db, written.idOf.get(key), { hasFile: () => false });
  return { db, ...written, one };
}

const search = (db, words, more = {}) => askSearch(db, { expression: askingExpression(words, more.named === undefined ? {} : { named: more.named }), limit: 100, ...Object.fromEntries(Object.entries(more).filter(([name]) => name !== 'named')) });

test('askingScope is one rule: no notice, no muted conversation, no application, none the owner left out', () => {
  assert.deepEqual({ ...askingScope() }, { where: "(m.type NOT IN ('system', 'revoked')) AND c.muted = 0 AND c.type != 'app'", params: [] });
  assert.deepEqual({ ...askingScope([12, 7, 0, -1, 2.5]) }, { where: "(m.type NOT IN ('system', 'revoked')) AND c.muted = 0 AND c.type != 'app' AND c.id NOT IN (?, ?)", params: [12, 7] });
});

test('askingExpression names the columns a message speaks in, and adds the sender and the conversation for a name', () => {
  assert.equal(askingExpression([]), '');
  assert.equal(askingExpression(['整改', '报告']), '{body voice ocr quote_text attach}: "整 改" AND {body voice ocr quote_text attach}: "报 告"');
  assert.equal(askingExpression(['林远', '报告'], { named: ['林远'] }), '{body voice ocr quote_text attach person conv}: "林 远" AND {body voice ocr quote_text attach}: "报 告"');
  assert.equal(askingExpression(['巡检'], { everywhere: true }), '{body voice ocr quote_text attach person conv}: "巡 检"');
  // A word that is nothing but punctuation has no term, as in the search of the pages; a phrase with a quote in it is written as the index reads a quote.
  assert.equal(askingExpression(['！', '，']), '');
  assert.equal(askingExpression(['巡检"记录']), '{body voice ocr quote_text attach}: "巡 检 "" 记 录"');
  assert.equal(searchExpression('巡检"记录'), '"巡 检 "" 记 录"');
  assert.throws(() => askingExpression(['上半年工作总结的整改情况报告']), TooLongSearch);
  assert.deepEqual([...OWN_COLUMNS], ['body', 'voice', 'ocr', 'quote_text', 'attach']);
});

test("askSearch reads the newest first, in the five columns of a message's own, never by the name of its group alone", (t) => {
  const { db, conversationOf } = corpus(t);
  const found = askSearch(db, { expression: askingExpression(['整改']), limit: 60 });
  assert.ok(found.total >= 50);
  assert.equal(found.total, found.items.length);
  const times = found.items.map((one) => one.message.sentAt);
  assert.deepEqual(times, times.slice().sort((a, b) => b - a));
  const safety = conversationOf.get('safety');
  const ofTheGroup = found.items.filter((one) => one.conversation.id === safety);
  assert.ok(ofTheGroup.length > 0);
  for (const one of ofTheGroup) assert.match(wordsOfMessage(one.message), /整改/u);
  // The name of the group alone is no match in the five columns; in all seven it is.
  const everywhere = askSearch(db, { expression: askingExpression(['安全生产'], { everywhere: true }), limit: 60 });
  assert.equal(everywhere.total, 60);
  assert.ok(everywhere.items.some((one) => one.conversation.id === safety && !wordsOfMessage(one.message).includes('安全生产')));
  const own = askSearch(db, { expression: askingExpression(['安全生产']), limit: 60 });
  for (const one of own.items) assert.ok(wordsOfMessage(one.message).includes('安全生产'));
});

test('the scope is asked of every search', (t) => {
  const { db, conversationOf, idOf } = corpus(t);
  db.prepare("UPDATE conversations SET muted = 1 WHERE channel = 'wecom' AND title = '林远'").run();
  assert.ok(!ids(search(db, ['整改', '报告'])).includes(idOf.get('L01')));
  db.prepare("UPDATE conversations SET muted = 0 WHERE channel = 'wecom' AND title = '林远'").run();
  const leftOut = search(db, ['整改', '通知'], { excluded: [conversationOf.get('project')] });
  assert.ok(!ids(leftOut).includes(idOf.get('P13')));
  assert.ok(ids(search(db, ['整改', '通知'])).includes(idOf.get('P13')));
  assert.ok(!ids(search(db, ['审批'])).includes(idOf.get('A01')));
  assert.ok(!ids(search(db, ['撤回了'])).includes(idOf.get('R01')));
  assert.ok(!ids(search(db, ['加入了'])).includes(idOf.get('S01')));
});

test("a word that is a contact's name also finds what he sent and his chat", (t) => {
  const { db, idOf } = corpus(t);
  const words = ['林远', '报告', '林远山', '吴编造'];
  assert.deepEqual(namesAmong(db, words), ['林远', '林远山', '吴编造']);
  const found = ids(search(db, ['林远', '报告'], { named: ['林远'] }));
  assert.ok(found.includes(idOf.get('L01')));
  assert.ok(found.includes(idOf.get('L06')));
  assert.ok(!found.includes(idOf.get('N5-2')));
});

test('the time and the channel narrow it, the last millisecond of the time in', (t) => {
  const { db, idOf } = corpus(t);
  const monday = FIXED_NOW - 3 * DAY - 10 * HOUR;
  const thatDay = ids(search(db, ['整改'], { since: monday, until: monday + DAY - 1 }));
  assert.ok(thatDay.includes(idOf.get('F56')));
  assert.ok(!thatDay.includes(idOf.get('F57')));
  assert.ok(!thatDay.includes(idOf.get('K03')));
  assert.ok(!thatDay.includes(idOf.get('L01')));
  // The end of the time is in: the moment a message was sent is found with it, and is not a millisecond before it.
  const sentAt = getMessage(db, idOf.get('Z01'), { hasFile: () => false }).message.sentAt;
  assert.ok(ids(search(db, ['巡检记录'], { since: monday, until: sentAt })).includes(idOf.get('Z01')));
  assert.ok(!ids(search(db, ['巡检记录'], { since: monday, until: sentAt - 1 })).includes(idOf.get('Z01')));
  const qmx = ids(search(db, ['食堂改造'], { channel: 'qmx' }));
  assert.ok(qmx.includes(idOf.get('Q10')));
  assert.ok(!qmx.includes(idOf.get('P06')));
});

test('what a message says, from every place a search can find it', (t) => {
  const { db, idOf, one } = corpus(t);
  const mail = wordsOfMessage(one('M01').message).split('\n');
  assert.equal(mail[0], '主题：关于开展2026年度财务决算工作的通知');
  assert.match(mail[1], /^各单位：请于/u);
  assert.ok(wordsOfMessage(one('P03').message).split('\n').includes('文件：网络隐患排查表.xlsx'));
  // A file with no words beside it: its name is all it says.
  assert.equal(wordsOfMessage(one('P18').message), '文件：第四季度考勤汇总.xlsx');
  const named = wordsOfMessage(one('L01').message, { names: true, conversation: one('L01').conversation }).split('\n');
  assert.ok(named.includes('发送人：林远'));
  assert.ok(named.includes('会话：林远'));
  assert.ok(!wordsOfMessage(one('L01').message).includes('发送人'));
  // The subject alone says it: the body of that mail does not.
  const subjectAlone = wordsOfMessage(one('M09').message).split('\n');
  assert.match(subjectAlone[0], /^主题：关于.+办公楼停电检修的通知$/u);
  assert.equal(subjectAlone[1], '具体安排详见附件。');
  // Three places more (2026-12-23, found in review: the corpus had no such message): the message replied to, the words read off a picture, and what a link says of itself.
  assert.equal(wordsOfMessage(one('C01').message), '收到，照这个办。\n引用：吴编造：归档的钥匙放在综合室第三个抽屉，用完当天放回去。');
  assert.equal(wordsOfMessage(one('C02').message), '图片上的字：机房门禁卡登记在蓝色文件夹，每周五核对一次。');
  assert.equal(wordsOfMessage(one('C03').message), '十一月设备维护排班表\n链接：十一月设备维护排班表 — 信息中心');
  // And the index finds each by the words of that place alone.
  for (const [key, words] of [['C01', '钥匙'], ['C02', '蓝色文件夹'], ['C03', '设备维护排班表']]) {
    const found = askSearch(db, { expression: askingExpression([words]), limit: 5 }).items.map((one) => Number(one.message.id));
    assert.deepEqual(found, [idOf.get(key)], words);
  }
});

test('the index leads', (t) => {
  const { db } = corpus(t);
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${askSearchSql()}`).all(askingExpression(['整改']), 0, ANY_TIME, '', '', 60).map((row) => row.detail);
  assert.match(plan[0], /^SCAN messages_fts VIRTUAL TABLE INDEX/u);
  assert.match(plan[1], /^SEARCH m USING INTEGER PRIMARY KEY/u);
  assert.ok(!plan.some((line) => /^SCAN m\b/u.test(line)));
});

test('the search of the pages is not changed', (t) => {
  const { db, idOf } = corpus(t);
  assert.equal(searchMessages(db, { q: '巡检记录', limit: 20 }).items[0].message.id, idOf.get('Z01'));
});

test('a question is read with what its turns point at, as it stands now: the message an answered piece of work points at is read by its own number', (t) => {
  const { db, idOf, todoOf } = corpus(t);
  const store = createAskStore(db);
  const thread = store.makeThread({ kind: 'summary', title: '总结 12月14日到17日', now: FIXED_NOW });
  const turn = store.addTurn(thread, { question: '', request: { kind: 'summary', since: '2026-12-14', until: '2026-12-17' }, now: FIXED_NOW });
  store.updateTurn(turn, {
    status: 'done',
    answer: '派出去的活里，吴编造发来了文件。[2]',
    error: '',
    searched: 0,
    modelId: 'abc123',
    model: '编造的 abc123',
    inputTokens: 0,
    outputTokens: 0,
    tookMs: 1,
    sources: {
      numbers: { received: { wecom: 0, mail: 0, qmx: 0 }, sent: 0, made: 0, finished: 0, open: 0, overdue: 0, givenDue: 0 },
      facts: [
        { n: 1, group: 'numbers', kind: 'numbers', id: null },
        { n: 2, group: 'answered', kind: 'evidence', id: todoOf.get('T13'), messageId: idOf.get('P12') },
      ],
      cited: [2],
      unmarked: 0,
      brought: { answered: { shown: 1, of: 1 } },
    },
  });
  const read = askThread(db, { store, engine: { aheadOf: () => 0 }, id: thread });
  const fact = (n) => read.turns[0].sources.facts.find((one) => one.n === n);
  assert.deepEqual(fact(1), { n: 1, group: 'numbers', kind: 'numbers', id: null, cited: false });
  // The to-do is 14 and the message its answer was in is 12: another message has the to-do's number, and that one is not the answer.
  assert.notEqual(Number(todoOf.get('T13')), Number(idOf.get('P12')));
  assert.deepEqual([fact(2)?.group, fact(2)?.kind, fact(2)?.cited, fact(2)?.title, fact(2)?.assignee, fact(2)?.message?.id, fact(2)?.message?.kind, fact(2)?.message?.sender, fact(2)?.message?.revoked], ['answered', 'evidence', true, '整理巡检问题清单', '吴编造', idOf.get('P12'), 'message', '吴编造', false]);
  assert.deepEqual([read.turns[0].sources.cited, read.turns[0].ahead], [[2], 0]);
});

test('a to-do under 「依据」 carries the number the model was given for it — one past the last message — and a to-do that is gone moves no other (2026-12-23)', (t) => {
  // Found in review on 2026-12-23: the number was counted again on reading, and was one low; a to-do that was gone moved the others down one more.
  const { db, idOf, todoOf } = corpus(t);
  const store = createAskStore(db);
  const thread = store.makeThread({ kind: 'lookup', title: '巡检记录', now: FIXED_NOW });
  const turn = store.addTurn(thread, { question: '巡检记录', request: { kind: 'lookup', channel: 'all', span: 'all' }, now: FIXED_NOW });
  store.updateTurn(turn, {
    status: 'done',
    answer: '巡检记录发周编造是一件开着的待办。[4]',
    error: '',
    searched: 3,
    modelId: 'abc123',
    model: '编造的 abc123',
    inputTokens: 0,
    outputTokens: 0,
    tookMs: 1,
    // Three messages, then the to-dos: the engine numbers them 4 and 5, and the page says the same numbers.
    sources: { messages: [{ id: idOf.get('Z01'), cited: false }], around: [{ id: idOf.get('Z02'), of: idOf.get('Z01'), cited: false }, { id: idOf.get('Z03'), of: idOf.get('Z01'), cited: false }], earlier: [], todos: [{ id: todoOf.get('T02'), cited: true }, { id: todoOf.get('T01'), cited: false }], none: false },
  });
  const read = askThread(db, { store, engine: { aheadOf: () => 0 }, id: thread });
  const marked = read.turns[0].parts.filter((part) => 'marks' in part).flatMap((part) => part.marks);
  assert.deepEqual([read.turns[0].sources.todos.map((one) => [one.id, one.n, one.cited]), marked], [[[todoOf.get('T02'), 4, true], [todoOf.get('T01'), 5, false]], [4]], 'the number in the answer is the to-do’s on the page');
  // A turn kept before its to-dos carried their number is numbered as the engine numbered them; the first is one past the last message.
  const kept = store.turn(turn);
  const bare = { ...kept, sources: { ...kept.sources, todos: [{ id: todoOf.get('T02'), cited: true }, { id: todoOf.get('T01'), cited: false }] } };
  const messages = new Map([idOf.get('Z01'), idOf.get('Z02'), idOf.get('Z03')].map((id) => [Number(id), { id: Number(id), kind: 'message' }]));
  const toDo = (id) => ({ id: Number(id), kind: 'todo', title: '编造的', status: 'active', dueText: '', assignee: '' });
  assert.deepEqual(turnView(bare, { messages, toDos: new Map([[Number(todoOf.get('T02')), toDo(todoOf.get('T02'))], [Number(todoOf.get('T01')), toDo(todoOf.get('T01'))]]) }).sources.todos.map((one) => [one.id, one.n]), [[todoOf.get('T02'), 4], [todoOf.get('T01'), 5]], 'three messages, then the to-dos: 4 and 5');
  // The first to-do is gone: the second keeps the number it was given.
  assert.deepEqual(turnView(bare, { messages, toDos: new Map([[Number(todoOf.get('T01')), toDo(todoOf.get('T01'))]]) }).sources.todos.map((one) => [one.id, one.n]), [[todoOf.get('T01'), 5]]);
  assert.deepEqual(turnView(bare, { messages, toDos: new Map() }).sources.todos, []);
});
