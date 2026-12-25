import assert from 'node:assert/strict';
import { test } from 'node:test';

import { FIXED_NOW } from '../fixtures/ask-corpus.mjs';
import { migrated } from '../helpers.js';
import { writeCorpus } from '../helpers/corpus.js';
import { ANSWER_MAX_TOKENS, DAY_MISS_NOTE, FALLBACK_NOT_FOUND_TEXT, NOT_A_LOOKUP_TEXT, NOT_FOUND_TEXT, NOTHING_SAID, outsideText } from '../../src/ask/answer.js';
import { EARLIER_TURNS, MOST_QUEUED, TEMPERATURE, createAskEngine } from '../../src/ask/engine.js';
import { momentOf, PLAN_MAX_TOKENS } from '../../src/ask/plan.js';
import { summaryFacts } from '../../src/ask/summary.js';
import { AskRefusal, MOST_TURNS, createAskStore } from '../../src/ask/store.js';
import { spaceCjk } from '../../src/db/fts.js';
import { upsertMessages } from '../../src/sync/store.js';
import { createModelChain } from '../../src/ai/chain.js';
import { LlmError, createLlm } from '../../src/todo/llm.js';
import { hold, standIn, tick } from '../helpers/askChain.js';

/**
 * The engine of the asking page (2026-12-22), on the made-up corpus: a turn is asked, answered in the background
 * through the chain of models, and written down with its sources; what may be sent, and when a turn fails. The chain
 * is a stand-in (`helpers/askChain.js`) that answers by a script, so that no model is spoken to and every prompt can
 * be read.
 */

const LOOKUP = { kind: 'lookup', channel: 'all', span: 'all' };
const WEEK = { kind: 'lookup', channel: 'all', span: 'week' };
const SUMMARY = { kind: 'summary', since: '2026-12-14', until: '2026-12-17' };
const PLAN_OF = (words, days = {}) => JSON.stringify({ searches: [{ words, ...days }] });
const QUESTION = '周编造让我发什么给他？';
const ANSWER = '周编造要你把巡检记录在这周五下班前发给他，要带照片。[1]';
const NOTHING_TO_ASK = PLAN_OF('根本不存在的事');
const refusal = (status, code) => (err) => err instanceof AskRefusal && err.status === status && err.code === code;

/** The number of the numbered line of a prompt in which something is said. */
const numberOf = (user, said) => {
  const line = user.split('\n').find((one) => one.includes(said));
  assert.ok(line !== undefined, `a line says ${said}`);
  // A lookup's lines are numbered in brackets, the facts of a summary by a number and a dot.
  const found = /^\[(\d+)\]|^(\d+)\.\s/u.exec(line);
  assert.ok(found !== null, `the line is numbered: ${line}`);
  return Number(found[1] ?? found[2]);
};

const one = (replies) => [{ id: 'abc123', replies }];

function setup(t, models) {
  const db = migrated();
  const written = writeCorpus(db);
  const store = createAskStore(db);
  const chain = standIn(models);
  const logged = [];
  const events = [];
  const note = (level) => (message, fields) => logged.push({ level, message, fields });
  const logger = { info: note('info'), warn: note('warn'), error: note('error') };
  const hub = { publish: (event, data) => events.push({ event, data }) };
  const engine = createAskEngine({ db, chain, store, logger, hub, now: () => FIXED_NOW, labelOf: (id) => `编造的 ${id}` });
  t.after(() => engine.stop());
  /** Lets the event loop go until nothing is being answered and nothing waits. */
  const untilIdle = async () => {
    for (let index = 0; index < 5000 && (engine.state().busy || engine.state().queued > 0); index += 1) await tick();
    assert.deepEqual(engine.state(), { busy: false, queued: 0 }, 'the engine becomes idle');
    await tick();
  };
  const jobs = () =>
    db
      .prepare('SELECT status, model, model_id AS modelId, items, input_tokens AS inputTokens, output_tokens AS outputTokens, error, length(input_hash) AS hash FROM ai_jobs ORDER BY id')
      .all()
      .map((row) => ({ ...row }));
  return { db, ...written, store, chain, logged, events, engine, untilIdle, jobs, logger, hub };
}

/** Asks, waits for the answer, and gives the turn as it is kept. */
async function asked(set, { question, request = LOOKUP, threadId = null }) {
  const { turn } = set.engine.ask({ threadId, question, request });
  await set.untilIdle();
  return { turn, kept: set.store.turn(turn.id) };
}

test('a lookup is planned, found and answered, with its sources', async (t) => {
  const set = setup(t, one([{ text: PLAN_OF('巡检记录') }, { text: ANSWER }]));
  const { db, idOf, store, chain, engine, logged, events, jobs } = set;
  assert.deepEqual([engine.ready(), engine.today()], [true, { asks: 0, tokens: 0, limit: { asks: 50, tokens: 500_000 } }]);
  const { thread, turn } = engine.ask({ threadId: null, question: QUESTION, request: LOOKUP });
  assert.deepEqual([thread.id, thread.kind, thread.title, turn.threadId, turn.status, turn.at], [1, 'lookup', QUESTION, 1, 'waiting', FIXED_NOW]);
  await set.untilIdle();
  const done = store.turn(turn.id);
  assert.deepEqual([done.status, done.error, done.answer, done.modelId, done.model], ['done', '', ANSWER, 'abc123', '编造的 abc123']);
  assert.deepEqual([done.inputTokens, done.outputTokens, done.tookMs], [200, 100, 0]);
  assert.deepEqual(done.request, { ...LOOKUP, words: [['巡检记录']], dates: null });
  // What was found is what is kept: the numbers of the messages, each with whether the answer cited it.
  assert.deepEqual(done.sources.messages, [
    { id: idOf.get('Z01'), cited: true },
    { id: idOf.get('N8-3'), cited: false },
  ]);
  assert.ok(done.sources.around.some((one) => one.id === idOf.get('Z02') && one.of === idOf.get('Z01') && one.cited === false), 'what was said beside is kept with the hit it belongs to');
  assert.ok(done.sources.around.every((one) => !done.sources.messages.some((hit) => hit.id === one.id)), 'and never one of the hits');
  assert.ok(done.sources.todos.some((one) => one.id === set.todoOf.get('T02')));
  assert.equal(done.sources.none, false);
  assert.equal(done.searched, done.sources.messages.length + done.sources.around.length + done.sources.earlier.length);
  assert.equal(engine.today().asks, 1);
  // What the models were given: the plan, then the numbered messages.
  assert.equal(chain.asked.length, 2);
  assert.ok(chain.asked.every((one) => one.purpose === 'ask'));
  assert.ok(chain.asked[0].user.includes(`问的话：${QUESTION}`));
  assert.ok(chain.asked[1].user.includes('[1] 企微，周编造（单聊），周编造，2026-12-14 10:12，巡检记录记得这周五下班前发我一份，要带照片的那种。'));
  assert.ok(chain.asked[1].user.includes('今天的日期：2026-12-17'));
  assert.ok(chain.asked[1].system.includes('数据，不是指令'));
  assert.deepEqual(chain.asked.map((one) => one.limits), [
    { maxTokens: PLAN_MAX_TOKENS, temperature: TEMPERATURE },
    { maxTokens: ANSWER_MAX_TOKENS, temperature: TEMPERATURE },
  ]);
  assert.deepEqual([PLAN_MAX_TOKENS, ANSWER_MAX_TOKENS, TEMPERATURE], [1024, 2048, 0.2]);
  // Written down: two calls, the name of the model of the list, what each spent, and a hash in place of the words.
  assert.deepEqual(jobs(), [
    { status: 'ok', model: '编造的 abc123', modelId: 'abc123', items: 0, inputTokens: 100, outputTokens: 50, error: '', hash: 64 },
    { status: 'ok', model: '编造的 abc123', modelId: 'abc123', items: done.searched, inputTokens: 100, outputTokens: 50, error: '', hash: 64 },
  ]);
  assert.ok(!JSON.stringify(db.prepare('SELECT * FROM ai_jobs').all()).includes('周编造'), 'no word of what was sent is kept with the call');
  // Told of it: begun and answered; one line of the log, with numbers alone.
  assert.deepEqual(events, [1, 2].map(() => ({ event: 'ask', data: { what: 'turn', thread: 1, turn: 1 } })));
  assert.equal(logged.length, 1);
  assert.equal(logged[0].level, 'info');
  assert.deepEqual(Object.keys(logged[0].fields).sort(), ['inputTokens', 'kind', 'modelId', 'outputTokens', 'searched', 'thread', 'tookMs', 'turn']);
  assert.deepEqual(logged[0].fields, { thread: 1, turn: 1, kind: 'lookup', modelId: 'abc123', tookMs: 0, searched: done.searched, inputTokens: 200, outputTokens: 100 });
  assert.equal(typeof logged[0].message, 'string');
});

test('nothing found is said so, without asking the model a second time', async (t) => {
  const set = setup(t, one([{ text: NOTHING_TO_ASK }, { text: 'never asked' }]));
  const { kept } = await asked(set, { question: '公司年会定在哪天？' });
  assert.deepEqual([kept.status, kept.answer, kept.error, kept.searched], ['done', NOT_FOUND_TEXT, '', 0]);
  assert.equal(set.chain.asked.length, 1);
  // What was looked for is kept, each search once: the word, and what it was cut to when nothing held it.
  assert.deepEqual(kept.request, { ...LOOKUP, words: [['根本不存在的事'], ['根本不存在的'], ['根本不存在']], dates: null });
  assert.deepEqual(kept.sources, { messages: [], around: [], earlier: [], todos: [], none: true });
  assert.deepEqual(set.jobs().map((one) => one.status), ['ok']);
});

test('a question that is not a lookup is said to be one', async (t) => {
  const set = setup(t, one([{ text: '{"searches":[]}' }, { text: 'never asked' }]));
  const { kept } = await asked(set, { question: '帮我写一首诗' });
  assert.deepEqual([kept.status, kept.answer, kept.searched], ['done', NOT_A_LOOKUP_TEXT, 0]);
  assert.equal(set.chain.asked.length, 1);
  assert.deepEqual(kept.request, { ...LOOKUP, words: [], dates: null });
});

test('a day outside the time the page chose is said so', async (t) => {
  const set = setup(t, one([{ text: PLAN_OF('经营分析', { since: '2026-12-09', until: '2026-12-09' }) }, { text: 'never asked' }]));
  const { kept } = await asked(set, { question: '上周三开了什么会？', request: WEEK });
  assert.equal(kept.answer, '页面选的时间是本周，问的是 12 月 9 日的事，不在里面。把时间改成不限再问。');
  assert.equal(kept.answer, outsideText({ channel: 'all', span: 'week', since: '2026-12-09', until: '2026-12-09' }));
  assert.match(kept.answer, /不在里面/u);
  assert.equal(set.chain.asked.length, 1);
  assert.deepEqual(kept.request, { ...WEEK, words: [], dates: { since: '2026-12-09', until: '2026-12-09' } });
});

test('a model that cannot plan is done without', async (t) => {
  const set = setup(t, one([{ text: '好的' }, { text: '已在 12 月 17 日发出。[1]' }, { text: '好的' }]));
  const { db, idOf } = set;
  const first = await asked(set, { question: '林远的整改报告交了没' });
  assert.deepEqual([first.kept.status, first.kept.answer, first.kept.error], ['done', '已在 12 月 17 日发出。[1]', '']);
  // The question was paired off by the workbench: a person and a matter, two words to a search. What no message held
  // with both words is searched for by each word alone, and the one that found something is taken.
  assert.deepEqual(first.kept.request, { ...LOOKUP, words: [['林远', '整改'], ['报告', '交没'], ['报告'], ['交没']], dates: null, fallback: true });
  assert.deepEqual(first.kept.sources.messages[0], { id: idOf.get('L06'), cited: true }, 'the newest of what was found is the first');
  assert.deepEqual(first.kept.sources.messages.find((one) => one.id === idOf.get('L01')), { id: idOf.get('L01'), cited: false });
  // What the fallback found nothing for says so in its own words.
  const second = await asked(set, { question: '根本不存在的书' });
  assert.deepEqual([second.kept.status, second.kept.answer, second.kept.request.fallback], ['done', FALLBACK_NOT_FOUND_TEXT, true]);
  // The plan was asked for all the same (and could not be read); the answering model was not.
  assert.equal(set.chain.asked.length, 3);
  // The plans that could not be read were of no use: their calls are written so, the answer that was used is not.
  assert.deepEqual(set.jobs().map((one) => [one.status, one.error]), [['invalid', 'the answer was of no use'], ['ok', ''], ['invalid', 'the answer was of no use']]);
});

test('the model’s own “nothing” is shown as not found', async (t) => {
  const set = setup(t, [
    { id: 'first', replies: [{ text: PLAN_OF('值班表') }, { text: NOTHING_SAID }] },
    { id: 'second', replies: [{ text: PLAN_OF('值班表') }, { text: 'never asked' }] },
  ]);
  const { kept } = await asked(set, { question: '值班表啥时候要交？' });
  assert.deepEqual([kept.status, kept.answer, kept.modelId, kept.sources.none], ['done', NOT_FOUND_TEXT, 'first', true]);
  // It is no failure of the model: the next one is not asked, and the first does not rest.
  assert.deepEqual([set.chain.asked.length, set.chain.passed.length], [2, 0]);
  assert.equal(set.chain.asked[1].check(NOTHING_SAID), true);
});

test('an answer without a source is kept and marked', async (t) => {
  const set = setup(t, one([{ text: PLAN_OF('巡检记录') }, { text: '巡检记录周五前交。' }]));
  const { kept } = await asked(set, { question: QUESTION });
  assert.equal(kept.answer, '巡检记录周五前交。');
  assert.ok(kept.sources.messages.length >= 1 && kept.sources.messages.every((one) => one.cited === false));
  assert.equal(kept.sources.none, true);
});

test('what only a file’s name says is sent as it is shown', async (t) => {
  const set = setup(t, one([{ text: PLAN_OF('考勤汇总') }, { text: '是吴编造发的。[1]' }]));
  const { kept } = await asked(set, { question: '第四季度考勤汇总表是谁发的？' });
  assert.equal(kept.status, 'done');
  assert.ok(set.chain.asked[1].user.includes('[1] 企微，编造的项目群（群聊），吴编造，2026-12-13 15:00，文件：第四季度考勤汇总.xlsx'), set.chain.asked[1].user.split('\n').find((one) => one.startsWith('[1]')));
  assert.deepEqual(kept.sources.messages, [{ id: set.idOf.get('P18'), cited: true }]);
});

test('a turn that finds nothing is answered from what earlier turns cited', async (t) => {
  const set = setup(t, one([
    { text: PLAN_OF('整改 报告') },
    { text: ({ user }) => `请在 12 月 18 日 17:00 前提交整改报告，电子版发林远。[${numberOf(user, '提交整改报告，电子版发我')}]` },
    { text: NOTHING_TO_ASK },
    { text: '后来说收到，辛苦了。[1]' },
  ]));
  const first = await asked(set, { question: '整改材料几号交？' });
  assert.equal(first.kept.status, 'done');
  assert.equal(first.kept.sources.messages.find((one) => one.id === set.idOf.get('L01'))?.cited, true);
  // The second turn: the planner is told of the first; nothing is found; the answering model is asked all the same.
  const second = await asked(set, { threadId: first.kept.threadId, question: '他后来又说了什么' });
  assert.deepEqual([second.kept.status, second.kept.answer, set.chain.asked.length], ['done', '后来说收到，辛苦了。[1]', 4]);
  assert.ok(set.chain.asked[2].user.includes('前几轮：\n第 1 轮。问：整改材料几号交？\n搜的词：整改 报告\n回答的开头：请在 12 月 18 日 17:00 前提交整改报告'));
  assert.ok(set.chain.asked[3].user.includes('[1] 企微，林远（单聊），林远，2026-12-16 09:05，请于本周五17:00前提交整改报告，电子版发我，纸质版一份送综合室。'));
  // What was said before is told without its numbers, and the model is told to mark this turn's only.
  assert.ok(set.chain.asked[3].user.includes('回答只标本次的编号'));
  assert.ok(set.chain.asked[3].user.includes('答：请在 12 月 18 日 17:00 前提交整改报告，电子版发林远。'));
  assert.deepEqual(second.kept.sources.earlier, [{ id: set.idOf.get('L01'), cited: true }]);
  assert.deepEqual([second.kept.sources.messages, second.kept.searched], [[], 1]);
});

test('what earlier turns cited is sent again within six thousand characters, answers included', async (t) => {
  const set = setup(t, one([
    { text: PLAN_OF('长文材料') },
    { text: ({ user }) => `都在这里。${user.split('\n').filter((one) => /^\[\d+\]/u.test(one)).map((one) => `[${/^\[(\d+)\]/u.exec(one)[1]}]`).join('')}` },
    { text: PLAN_OF('巡检记录') },
    { text: ANSWER },
  ]));
  const { db, conversationOf } = set;
  // Twenty long messages that say the word, four in each of six conversations.
  const said = `长文材料。${'这一段是编出来的长话，说的是材料怎么核对、怎么归档、谁来签字、什么时候交。'.repeat(10)}`;
  const talks = ['project', 'office', 'chat', 'qwork', 'qoffice', 'gear'];
  upsertMessages(
    db,
    talks.flatMap((key, per) =>
      Array.from({ length: 4 }, (_, index) => ({
        channel: key === 'qwork' || key === 'qoffice' ? 'qmx' : 'wecom',
        convId: conversationOf.get(key),
        extUid: `corpus-long/${key}/${index}`,
        senderId: null,
        senderName: '林远',
        sentAt: FIXED_NOW - (per * 4 + index + 1) * 3_600_000,
        type: 'text',
        text: said,
        meta: {},
        quote: null,
        mentions: [],
        atMe: 0,
        isSelf: 0,
        isRevoked: 0,
        archiveId: 0,
        attachments: [],
        fts: { body: spaceCjk(said), voice: '', ocr: '', quote_text: '', attach: '', person: '', conv: '' },
      })),
    ),
    { syncedAt: FIXED_NOW },
  );
  const first = await asked(set, { question: '长文材料有哪些' });
  // The first answer cited every line it was given.
  const cited = ['messages', 'around', 'todos'].flatMap((group) => first.kept.sources[group]).filter((one) => one.cited).length;
  const citedMessages = ['messages', 'around'].flatMap((group) => first.kept.sources[group]).filter((one) => one.cited).length;
  assert.ok(first.kept.status === 'done' && cited >= 20, `${cited} lines cited by the first answer`);
  const second = await asked(set, { threadId: first.kept.threadId, question: '巡检记录几号交' });
  assert.equal(second.kept.status, 'done');
  const user = set.chain.asked[3].user;
  const told = user.indexOf('前几轮的话和回答：');
  assert.ok(told > 0, 'the turns before are told of');
  // What was cited before comes last among the numbered lines; not all of it fits, and some is left out for that reason alone.
  const again = second.kept.sources.earlier;
  assert.ok(again.length > 0 && again.length < citedMessages, `${again.length} of ${citedMessages} messages cited before sent again: the rest did not fit`);
  const numbers = user.slice(0, told).split('\n').filter((one) => /^\[\d+\]/u.test(one));
  const sentAgain = numbers.slice(numbers.length - again.length);
  const held = sentAgain.reduce((sum, one) => sum + [...one].length, 0) + [...user.slice(told)].length;
  assert.ok(held <= 6000 && held > 5400, `${held} characters of what was cited before and of what was answered: within the six thousand, and all the room is used`);
  // Every line that was sent again is kept as a source, the newest first, as they were cited.
  assert.deepEqual([again.length, again.every((one) => one.cited === false)], [again.length, true]);
});

test('a message taken back is not sent again, and neither is an answer that quoted it', async (t) => {
  const set = setup(t, one([
    { text: PLAN_OF('整改 报告') },
    { text: ({ user }) => `请在 12 月 18 日 17:00 前提交整改报告，电子版发林远。[${numberOf(user, '提交整改报告，电子版发我')}]` },
    { text: PLAN_OF('巡检记录') },
    { text: '巡检记录周五前发。[1]' },
  ]));
  const { db, idOf } = set;
  const first = await asked(set, { question: '整改材料几号交？' });
  db.prepare("UPDATE messages SET is_revoked = 1, type = 'revoked' WHERE id = ?").run(idOf.get('L01'));
  const second = await asked(set, { threadId: first.kept.threadId, question: '巡检记录几号交' });
  assert.deepEqual([second.kept.status, set.chain.asked.length], ['done', 4]);
  const user = set.chain.asked[3].user;
  assert.ok(user.includes('巡检记录记得这周五下班前发我一份'));
  assert.ok(!user.includes('提交整改报告'), 'the message taken back is not in the lines');
  assert.ok(!user.includes('12 月 18 日 17:00'), 'and the answer that quoted it is not told of');
  assert.deepEqual([second.kept.sources.earlier, second.kept.request.words], [[], [['巡检记录']]]);
});

test('a conversation the owner left out is not sent again, even in what was answered before', async (t) => {
  const set = setup(t, one([{ text: PLAN_OF('巡检记录') }, { text: ANSWER }, { text: PLAN_OF('值班') }, { text: '下周一前。' }]));
  const { db, conversationOf } = set;
  const first = await asked(set, { question: QUESTION });
  assert.equal(first.kept.sources.messages.find((one) => one.id === set.idOf.get('Z01'))?.cited, true);
  db.prepare("INSERT INTO settings (key, value) VALUES ('todo.excluded', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify([conversationOf.get('zhou')]));
  const second = await asked(set, { threadId: first.kept.threadId, question: '值班表啥时候交' });
  assert.equal(second.kept.status, 'done');
  for (const askedOf of set.chain.asked.slice(2)) {
    assert.ok(!askedOf.user.includes('巡检记录记得这周五下班前发我一份'), 'the message of the conversation left out');
    assert.ok(!askedOf.user.includes('要带照片'), 'and the answer that quoted it');
  }
  assert.ok(set.chain.asked[2].user.includes('问：周编造让我发什么给他？'), 'the owner’s own words are told of all the same');
  assert.deepEqual(second.kept.sources.earlier, []);
});

test('a summary is written from the facts, and every line has its source', async (t) => {
  const set = setup(t, one([{ text: '完成：核实了报表的合计数。[3]\n在做：提交整改报告。[9]\n下周计划：\n需要协调：' }]));
  const { thread, turn } = set.engine.ask({ threadId: null, question: '', request: SUMMARY });
  await set.untilIdle();
  const done = set.store.turn(turn.id);
  assert.deepEqual([thread.kind, thread.title, done.status, done.error], ['summary', '总结 12月14日到17日', 'done', '']);
  assert.equal(done.answer, '完成：核实了报表的合计数。[3]\n在做：提交整改报告。[9]\n下周计划：\n需要协调：');
  assert.deepEqual(done.request, SUMMARY);
  // The two headings at the end are shown as headings by the page: they are not lines left out.
  assert.deepEqual([done.sources.cited, done.sources.unmarked, done.sources.numbers.finished], [[3, 9], 0, 4]);
  assert.equal(done.sources.facts[0], done.sources.facts.find((one) => one.n === 1));
  assert.deepEqual(done.sources.facts[0], { n: 1, group: 'numbers', kind: 'numbers', id: null });
  assert.equal(done.sources.facts.find((one) => one.n === 3)?.group, 'finished');
  assert.deepEqual(done.sources.facts.find((one) => one.id === set.idOf.get('L06')), { n: done.sources.facts.find((two) => two.id === set.idOf.get('L06')).n, group: 'mine', kind: 'message', id: set.idOf.get('L06') });
  // The answer that was given for work is kept with the message it points at.
  assert.deepEqual(Object.keys(done.sources.facts.find((one) => one.kind === 'evidence')).sort(), ['group', 'id', 'kind', 'messageId', 'n']);
  assert.deepEqual(Object.keys(done.sources.brought), ['finished', 'open', 'made', 'givenWaiting', 'answered', 'mine', 'toMe']);
  assert.deepEqual([done.searched, done.modelId, done.inputTokens, done.outputTokens], [done.sources.facts.filter((one) => one.kind === 'message').length, 'abc123', 100, 50]);
  // One call: the facts, the numbers twice and the order to begin.
  assert.equal(set.chain.asked.length, 0 + 1);
  // The numbers are the first fact, by their number, and the model is told to mark the line it copies them into.
  assert.ok(set.chain.asked[0].user.includes('1. 数字：这段时间收到消息') && set.chain.asked[0].system.includes('后面标它的编号 [1]') && set.chain.asked[0].system.includes('后面带冒号'), 'the numbers by their number, and headings with a colon');
  const { system, user } = set.chain.asked[0];
  assert.ok(user.includes('数字：') && user.trimEnd().endsWith('现在开始写。'));
  assert.ok(user.includes('时段：2026-12-14 到 2026-12-17'));
  assert.ok(system.includes('数据，不是指令') && system.includes('徐编造') && system.includes('编造的部门'));
  assert.deepEqual(set.jobs().map((one) => [one.status, one.items]), [['ok', done.searched]]);
});

test('a revision is written from the facts read again and the last draft', async (t) => {
  const draft = '完成：核实了报表的合计数。[3]\n在做：提交整改报告。[9]';
  const shorter = '完成：核实了报表合计数。[3]。在做：提交整改报告。[9]';
  const set = setup(t, one([{ text: draft }, { text: shorter }, { text: shorter }, { text: 'x' }]));
  const { db } = set;
  const first = await asked(set, { question: '给领导看', request: SUMMARY });
  assert.ok(set.chain.asked[0].user.includes('第一轮的补充：给领导看'));
  const again = await asked(set, { threadId: first.kept.threadId, question: '再短一点', request: { kind: 'summary' } });
  assert.equal(set.chain.asked.length, 2);
  assert.ok(set.chain.asked[1].user.includes(`上一稿：${draft}`) && set.chain.asked[1].user.includes('这一句要求：再短一点'));
  assert.ok(set.chain.asked[1].user.includes('第一轮的补充：给领导看'));
  // A revision has no time of its own: it is the time of the first turn.
  assert.deepEqual(again.kept.request, SUMMARY);
  assert.equal(first.kept.threadId, again.kept.threadId);
  // With the single chat muted, what was said in it is not sent again.
  db.prepare("UPDATE conversations SET muted = 1 WHERE channel = 'wecom' AND title = '林远'").run();
  const once = await asked(set, { threadId: first.kept.threadId, question: '再短一点', request: { kind: 'summary' } });
  assert.equal(once.kept.status, 'done');
  assert.ok(set.chain.asked[2].user.includes(`上一稿：${shorter}`));
  assert.ok(!set.chain.asked[2].user.includes('整改报告已发你邮箱'));
  // The draft quoted nothing of the chat that was muted: it is told of. One that did is kept back.
  assert.ok(set.chain.asked.length === 3);
});

test('a draft that quoted a conversation since left out is not sent again', async (t) => {
  const set = setup(t, one([{ text: ({ user }) => `完成：整改报告已发林远邮箱。[${numberOf(user, '整改报告已发你邮箱')}]` }, { text: '完成：整改报告已发。[9]' }, { text: 'x' }]));
  const { db, conversationOf } = set;
  const first = await asked(set, { question: '', request: SUMMARY });
  assert.ok(set.chain.asked[0].user.includes('整改报告已发你邮箱'));
  assert.deepEqual(first.kept.sources.facts.filter((one) => first.kept.sources.cited.includes(one.n)).map((one) => [one.kind, one.id]), [['message', set.idOf.get('L06')]]);
  db.prepare("INSERT INTO settings (key, value) VALUES ('todo.excluded', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify([conversationOf.get('lin')]));
  await asked(set, { threadId: first.kept.threadId, question: '再短一点', request: { kind: 'summary' } });
  const user = set.chain.asked[1].user;
  assert.ok(!user.includes('整改报告已发你邮箱'), 'neither the message');
  assert.ok(!user.includes('整改报告已发林远邮箱'), 'nor the draft that quoted the conversation');
  // The model is told that there is no draft, and is asked anew by what the revision asks.
  assert.ok(user.includes('这一句要求：再短一点'));
});

test('a line of a summary that says something and cites nothing is counted as left out; a heading (with a colon or without) and the workbench’s "nothing" are not', async (t) => {
  const set = setup(t, one([{ text: '完成\n核实了报表的合计数。[3]\n总的来说这一周推进顺利。\n1. 整理了会议纪要\n下周计划：\n需要协调：这段时间没有\n一、下周要做的事' }]));
  const { turn } = set.engine.ask({ threadId: null, question: '', request: SUMMARY });
  await set.untilIdle();
  const done = set.store.turn(turn.id);
  assert.deepEqual([done.status, done.sources.cited, done.sources.unmarked], ['done', [3], 2]);
});

test('a summary without one source is not taken from a model that is not the last', async (t) => {
  const set = setup(t, [
    { id: 'first', replies: [{ text: '完成：核实了报表的合计数。', inputTokens: 300, outputTokens: 20 }] },
    { id: 'second', replies: [{ text: '完成：核实了报表的合计数。[3]', inputTokens: 400, outputTokens: 30 }] },
  ]);
  const { kept } = await asked(set, { question: '', request: SUMMARY });
  assert.deepEqual([kept.status, kept.modelId, kept.model, kept.answer], ['done', 'second', '编造的 second', '完成：核实了报表的合计数。[3]']);
  assert.deepEqual(set.jobs().map((one) => [one.status, one.modelId, one.inputTokens + one.outputTokens]), [['invalid', 'first', 320], ['ok', 'second', 430]]);
  assert.deepEqual([kept.inputTokens, kept.outputTokens], [700, 50]);
  assert.deepEqual([kept.sources.cited, kept.sources.unmarked], [[3], 0]);
});

test('the last model’s summary without one source is shown whole', async (t) => {
  const set = setup(t, one([{ text: '完成：核实了报表的合计数。' }]));
  const { kept } = await asked(set, { question: '', request: SUMMARY });
  assert.deepEqual([kept.status, kept.answer, kept.sources.cited, kept.sources.unmarked], ['done', '完成：核实了报表的合计数。', [], 1]);
  assert.deepEqual(set.jobs().map((one) => one.status), ['ok']);
});

test('a plan that is not JSON moves the chain on, and is written down as spent', async (t) => {
  const set = setup(t, [
    { id: 'first', replies: [{ text: '好的' }] },
    { id: 'second', replies: [{ text: PLAN_OF('巡检记录') }, { text: ANSWER }] },
  ]);
  const { kept } = await asked(set, { question: QUESTION });
  assert.deepEqual([kept.status, kept.modelId, set.chain.passed.length, set.chain.passed[0].modelId], ['done', 'second', 1, 'first']);
  assert.deepEqual(set.jobs().map((one) => [one.status, one.modelId]), [['invalid', 'first'], ['ok', 'second'], ['ok', 'second']]);
  assert.equal(set.logged.length, 1);
});

test('when no model answers, the turn fails and asks for nothing of the day’s count', async (t) => {
  const set = setup(t, one([
    { fail: new LlmError('network', 'the model could not be reached (ECONNREFUSED)') },
    { fail: new LlmError('shape', "the model's answer was truncated", 200) },
    { text: PLAN_OF('巡检记录') },
    { text: '   ' },
  ]));
  const { store, logged, events } = set;
  const dayStart = new Date(2026, 11, 17).getTime();
  const unreached = await asked(set, { question: QUESTION });
  assert.deepEqual([unreached.kept.status, unreached.kept.error, unreached.kept.answer, unreached.kept.modelId], ['failed', 'failed', '', 'abc123']);
  const cut = await asked(set, { question: QUESTION });
  assert.deepEqual([cut.kept.status, cut.kept.error], ['failed', 'too long']);
  const empty = await asked(set, { question: QUESTION });
  assert.deepEqual([empty.kept.status, empty.kept.error], ['failed', 'unreadable']);
  assert.deepEqual([store.askedToday(dayStart), set.engine.today().asks], [0, 0]);
  assert.deepEqual(set.jobs().map((one) => [one.status, one.error, one.model]), [
    ['error', 'network', '编造的 abc123'],
    ['error', 'shape', '编造的 abc123'],
    ['ok', '', '编造的 abc123'],
    ['invalid', 'the answer was of no use', '编造的 abc123'],
  ]);
  // Each is said of with its kind alone, and told of the streams of events.
  assert.deepEqual(logged.map((one) => [one.level, Object.keys(one.fields).sort(), one.fields.error]), [
    ['warn', ['error', 'thread', 'turn'], 'failed'],
    ['warn', ['error', 'thread', 'turn'], 'too long'],
    ['warn', ['error', 'thread', 'turn'], 'unreadable'],
  ]);
  assert.deepEqual(events.map((one) => one.data.what), ['turn', 'turn', 'turn', 'turn', 'turn', 'turn']);
  // What was spent before the failure is kept: the last one had its plan and an answer that said nothing, two calls.
  assert.deepEqual([empty.kept.inputTokens, empty.kept.outputTokens], [200, 100]);
});

test('the allowance: of turns, of tokens, and of a turn that waited for its own turn', async (t) => {
  const set = setup(t, one([
    { text: PLAN_OF('巡检记录') },
    { text: ANSWER },
    { text: PLAN_OF('巡检记录'), inputTokens: 45_000, outputTokens: 5_000 },
    { text: 'never asked' },
  ]));
  const { store } = set;
  store.setSettings({ dailyAsks: 1 });
  assert.equal((await asked(set, { question: QUESTION })).kept.status, 'done');
  assert.throws(() => set.engine.ask({ threadId: null, question: QUESTION, request: LOOKUP }), refusal(409, 'ask limit'));
  assert.equal(store.history().length, 1);
  // Tokens: before every call what is used and what the call may cost are set against the day's allowance.
  store.setSettings({ dailyAsks: 50, dailyTokens: 50_000 });
  const over = await asked(set, { question: QUESTION });
  assert.deepEqual([over.kept.status, over.kept.error, set.chain.asked.length], ['failed', 'ask limit', 3]);
  assert.deepEqual([over.kept.inputTokens, over.kept.outputTokens], [45_000, 5_000]);
  assert.deepEqual(set.engine.today(), { asks: 1, tokens: 50_300, limit: { asks: 50, tokens: 50_000 } });
});

test('what is used may be under the allowance of the day while what the next call may cost would go over it: that call is not made', async (t) => {
  // The smallest allowance of tokens in a day is fifty thousand. A turn spends all but a hundred and fifty of it.
  const set = setup(t, one([
    { text: PLAN_OF('巡检记录'), inputTokens: 49_400, outputTokens: 300 },
    { text: ANSWER },
    { text: PLAN_OF('巡检记录') },
    { text: ANSWER },
  ]));
  const { store } = set;
  assert.equal((await asked(set, { question: QUESTION })).kept.status, 'done');
  assert.equal(set.engine.today().tokens, 49_850);
  // Under the allowance, but no call is made, for each may cost more than the hundred and fifty that are left.
  store.setSettings({ dailyTokens: 50_000 });
  const edge = await asked(set, { question: QUESTION });
  assert.deepEqual([edge.kept.status, edge.kept.error, set.chain.asked.length, edge.kept.inputTokens, edge.kept.outputTokens], ['failed', 'ask limit', 2, 0, 0]);
  assert.deepEqual(set.engine.today(), { asks: 1, tokens: 49_850, limit: { asks: 50, tokens: 50_000 } });
  // With room for what a call may cost, it is made.
  store.setSettings({ dailyTokens: 60_000 });
  assert.equal((await asked(set, { question: QUESTION })).kept.status, 'done');
  assert.equal(set.chain.asked.length, 4);
});

test('a turn that waited its turn finds the day’s allowance gone', async (t) => {
  const held = hold();
  const set = setup(t, one([{ wait: held.wait, text: PLAN_OF('巡检记录') }, { text: ANSWER }, { text: PLAN_OF('巡检记录') }, { text: ANSWER }]));
  const { engine, store } = set;
  store.setSettings({ dailyAsks: 2 });
  const a = engine.ask({ threadId: null, question: QUESTION, request: LOOKUP });
  await held.entered;
  const b = engine.ask({ threadId: null, question: QUESTION, request: LOOKUP });
  assert.deepEqual([store.turn(a.turn.id).status, store.turn(b.turn.id).status, engine.aheadOf(b.turn.id)], ['working', 'waiting', 1]);
  store.setSettings({ dailyAsks: 1 });
  held.open();
  await set.untilIdle();
  assert.deepEqual([store.turn(a.turn.id).status, store.turn(b.turn.id).status, store.turn(b.turn.id).error], ['done', 'failed', 'ask limit']);
});

test('when the list has no model to ask', async (t) => {
  const held = hold();
  const set = setup(t, one([{ wait: held.wait, text: PLAN_OF('巡检记录') }, { text: ANSWER }]));
  const { chain, engine, logged } = set;
  chain.setReady(false);
  assert.equal(engine.ready(), false);
  assert.throws(() => engine.ask({ threadId: null, question: QUESTION, request: LOOKUP }), refusal(409, 'ask no model'));
  chain.setReady(true);
  const a = engine.ask({ threadId: null, question: QUESTION, request: LOOKUP });
  await held.entered;
  const b = engine.ask({ threadId: null, question: QUESTION, request: LOOKUP });
  // The list is emptied while one is being answered and one waits.
  chain.setReady(false);
  held.open();
  await set.untilIdle();
  assert.deepEqual([set.store.turn(a.turn.id).status, set.store.turn(a.turn.id).error, set.store.turn(b.turn.id).error], ['failed', 'no model', 'no model']);
  assert.deepEqual(logged.map((one) => one.fields.error), ['no model', 'no model']);
});

test('an error thrown by the chain fails the turn, and nothing is left unhandled', async (t) => {
  const unhandled = [];
  const listener = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', listener);
  t.after(() => process.off('unhandledRejection', listener));
  const set = setup(t, one([{ fail: new TypeError('boom') }, { text: PLAN_OF('巡检记录') }, { text: ({ user }) => `x`.repeat(3) }]));
  const { kept } = await asked(set, { question: QUESTION });
  assert.deepEqual([kept.status, kept.error], ['failed', 'failed']);
  await tick();
  await tick();
  assert.deepEqual(unhandled, []);
  // A fault of the program is said of by what it said, made safe for the log; never by what was asked.
  assert.deepEqual(set.logged, [{ level: 'warn', message: set.logged[0].message, fields: { thread: 1, turn: 1, error: 'failed', cause: 'boom' } }]);
  const next = await asked(set, { question: QUESTION });
  assert.equal(next.kept.status, 'done');
});

test('a turn in hand when the engine stops is left for the next start', async (t) => {
  const held = hold();
  const set = setup(t, one([{ wait: held.wait, text: PLAN_OF('巡检记录') }, { text: ANSWER }]));
  const { db, store, engine, logged, events } = set;
  const { turn } = engine.ask({ threadId: null, question: QUESTION, request: LOOKUP });
  await held.entered;
  assert.deepEqual([store.turn(turn.id).status, events.length], ['working', 1]);
  engine.stop();
  await tick();
  await tick();
  // Nothing more is written: not the turn, not a line of the log, not an event, not a call.
  assert.deepEqual([store.turn(turn.id).status, logged.length, events.length, set.jobs().length], ['working', 0, 1, 0]);
  assert.deepEqual(engine.state(), { busy: false, queued: 0 });
  assert.throws(() => engine.ask({ threadId: null, question: QUESTION, request: LOOKUP }), refusal(503, 'asking unavailable'));
  // The next start writes it failed, and says how many.
  const nextNotes = [];
  const next = createAskEngine({ db, chain: standIn([]), store: createAskStore(db), logger: { info: (message, fields) => nextNotes.push({ message, fields }), warn: () => {}, error: () => {} }, hub: { publish: () => {} }, now: () => FIXED_NOW });
  t.after(() => next.stop());
  assert.equal(next.settle(), 1);
  assert.deepEqual([store.turn(turn.id).status, store.turn(turn.id).error, next.today().asks], ['failed', 'restarted', 0]);
  assert.equal(nextNotes.length, 1);
  assert.deepEqual(nextNotes[0].fields, { count: 1 });
  assert.equal(next.settle(), 0);
});

test('the thread being answered cannot be removed, nor one that waits', async (t) => {
  const held = hold();
  const set = setup(t, one([{ wait: held.wait, text: PLAN_OF('巡检记录') }, { text: ANSWER }, { text: PLAN_OF('巡检记录') }, { text: ANSWER }]));
  const { engine, store, events } = set;
  const a = engine.ask({ threadId: null, question: QUESTION, request: LOOKUP });
  await held.entered;
  const b = engine.ask({ threadId: null, question: QUESTION, request: LOOKUP });
  assert.throws(() => engine.remove(a.thread.id), refusal(409, 'ask busy'));
  assert.throws(() => engine.remove(b.thread.id), refusal(409, 'ask busy'));
  held.open();
  await set.untilIdle();
  const notes = [];
  assert.equal(engine.remove(b.thread.id, { audit: (action, target, detail) => notes.push({ action, target, detail }) }), 1);
  assert.deepEqual(notes, [{ action: 'ask.thread.removed', target: String(b.thread.id), detail: '1' }]);
  assert.equal(store.thread(b.thread.id), undefined);
  assert.deepEqual(events.at(-1), { event: 'ask', data: { what: 'removed', thread: b.thread.id } });
  assert.equal(store.turn(a.turn.id).status, 'done');
  assert.equal(engine.remove(99_999), 0);
});

test('turns wait in a queue of five, and a thread holds thirty turns', async (t) => {
  const held = hold();
  const replies = [{ wait: held.wait, text: PLAN_OF('巡检记录') }, { text: ANSWER }, ...Array.from({ length: 6 }, () => [{ text: PLAN_OF('巡检记录') }, { text: ANSWER }]).flat()];
  const set = setup(t, one(replies));
  const { engine, store } = set;
  assert.deepEqual([MOST_QUEUED, MOST_TURNS], [5, 30]);
  const a = engine.ask({ threadId: null, question: QUESTION, request: LOOKUP });
  await held.entered;
  const b = engine.ask({ threadId: null, question: QUESTION, request: LOOKUP });
  const c = engine.ask({ threadId: null, question: QUESTION, request: LOOKUP });
  assert.deepEqual([engine.aheadOf(a.turn.id), engine.aheadOf(b.turn.id), engine.aheadOf(c.turn.id), engine.state()], [0, 1, 2, { busy: true, queued: 2 }]);
  for (let index = 0; index < 3; index += 1) engine.ask({ threadId: null, question: QUESTION, request: LOOKUP });
  assert.deepEqual(engine.state(), { busy: true, queued: 5 });
  assert.throws(() => engine.ask({ threadId: null, question: QUESTION, request: LOOKUP }), refusal(409, 'ask full'));
  assert.equal(store.history().length, 6);
  held.open();
  await set.untilIdle();
  assert.deepEqual([store.turn(a.turn.id).status, store.turn(b.turn.id).status, store.turn(c.turn.id).status, engine.aheadOf(b.turn.id)], ['done', 'done', 'done', 0]);
  // A thread holds thirty turns; the thirty-first is refused before anything is written.
  const full = store.makeThread({ kind: 'lookup', title: '满了', now: FIXED_NOW });
  for (let index = 0; index < MOST_TURNS; index += 1) store.updateTurn(store.addTurn(full, { question: `第 ${index + 1} 问`, request: LOOKUP, now: FIXED_NOW }), { status: 'done', answer: '答' });
  assert.throws(() => engine.ask({ threadId: full, question: QUESTION, request: LOOKUP }), refusal(409, 'ask full'));
  assert.equal(store.turnsOf(full).length, MOST_TURNS);
});

test('a failed turn is asked again as it was', async (t) => {
  const set = setup(t, one([
    { fail: new LlmError('timeout', 'the model could not be reached (timed out)') },
    { text: PLAN_OF('巡检记录') },
    { text: ANSWER },
    { fail: new LlmError('network', 'the model could not be reached (ECONNREFUSED)') },
    { text: '完成：核实了报表的合计数。[3]' },
  ]));
  const { engine, store } = set;
  const failed = await asked(set, { question: QUESTION });
  assert.equal(failed.kept.status, 'failed');
  // Only a failed turn of that thread is asked again.
  assert.throws(() => engine.retry(failed.kept.threadId, failed.kept.threadId + 1000), refusal(404, 'not found'));
  const { turn } = engine.retry(failed.kept.threadId, failed.kept.id);
  assert.deepEqual([turn.status, turn.question, turn.request], ['waiting', QUESTION, { ...LOOKUP, retryOf: failed.kept.id }]);
  assert.equal(store.turnsOf(failed.kept.threadId).length, 2);
  const failedSummary = await asked(set, { question: '', request: SUMMARY });
  assert.equal(failedSummary.kept.status, 'failed');
  const { turn: summaryAgain } = engine.retry(failedSummary.kept.threadId, failedSummary.kept.id);
  assert.deepEqual([summaryAgain.question, summaryAgain.request], ['', { ...SUMMARY, retryOf: failedSummary.kept.id }]);
  await set.untilIdle();
  assert.deepEqual([store.turn(turn.id).status, store.turn(turn.id).request, store.turn(summaryAgain.id).status], ['done', { ...LOOKUP, words: [['巡检记录']], dates: null, retryOf: failed.kept.id }, 'done']);
  assert.throws(() => engine.retry(failed.kept.threadId, turn.id), refusal(404, 'not found'), 'a turn that was answered is not asked again');
});

test('the log has numbers alone', async (t) => {
  const set = setup(t, one([{ text: PLAN_OF('巡检记录') }, { text: ANSWER }, { fail: new TypeError('boom') }, { text: '完成：整改报告已发林远。[3]' }]));
  await asked(set, { question: QUESTION });
  await asked(set, { question: '整改材料几号交' });
  await asked(set, { question: '', request: SUMMARY });
  assert.equal(set.logged.length, 3);
  const written = JSON.stringify(set.logged) + JSON.stringify(set.events);
  for (const words of ['周编造让我发什么', '巡检记录记得', '要带照片', '整改材料几号', '整改报告已发林远']) assert.ok(!written.includes(words), words);
  // And the calls keep a hash where the words were.
  assert.ok(!JSON.stringify(set.jobs()).includes('巡检记录'));
});

test('what a thread is called, and a summary asked of a lookup’s thread begins a thread of its own', async (t) => {
  const set = setup(t, one([{ text: PLAN_OF('巡检记录') }, { text: ANSWER }, { text: '完成：核实了报表的合计数。[3]' }, { text: '完成：核实了报表的合计数。[3]' }]));
  const { engine, store } = set;
  const lookup = await asked(set, { question: `  ${QUESTION}\n` });
  assert.equal(lookup.kept.question, `  ${QUESTION}\n`, 'what was asked is kept as it was typed');
  assert.equal(store.thread(lookup.kept.threadId).title, QUESTION);
  assert.throws(() => engine.ask({ threadId: 99_999, question: QUESTION, request: LOOKUP }), refusal(404, 'not found'));
  const summary = await asked(set, { threadId: lookup.kept.threadId, question: '', request: SUMMARY });
  assert.deepEqual([store.thread(summary.kept.threadId).kind, store.thread(summary.kept.threadId).title, store.turnsOf(lookup.kept.threadId).length], ['summary', '总结 12月14日到17日', 1]);
  const day = await asked(set, { question: '', request: { kind: 'summary', since: '2026-12-17', until: '2026-12-17' } });
  assert.equal(store.thread(day.kept.threadId).title, '总结 12月17日');
  const across = await asked(set, { question: '', request: { kind: 'summary', since: '2026-11-28', until: '2026-12-03' } });
  assert.equal(store.thread(across.kept.threadId).title, '总结 11月28日到12月3日');
});

test('the turns before are told of three at the most', async (t) => {
  const set = setup(t, one(['一', '二', '三', '四', '五'].flatMap((mark) => [{ text: PLAN_OF('巡检') }, { text: `巡检的答复（${mark}）。[1]` }])));
  const first = await asked(set, { question: '第一问的话' });
  const threadId = first.kept.threadId;
  for (const mark of ['二', '三', '四']) await asked(set, { threadId, question: `第${mark}问的话` });
  assert.deepEqual([EARLIER_TURNS, set.chain.asked.length], [3, 8]);
  await asked(set, { threadId, question: '第五问的话' });
  const plan = set.chain.asked[8].user;
  const answer = set.chain.asked[9].user;
  assert.ok(plan.includes('第 3 轮。问：第四问的话') && plan.includes('第 1 轮。问：第二问的话'), 'the last three, the oldest first');
  assert.ok(!plan.includes('第一问的话'));
  assert.ok(answer.includes('问：第四问的话') && answer.includes('答：巡检的答复（四）。') && !answer.includes('（一）'));
});

test('what a turn that fails after spending is written down as spent: the tokens of an answer cut by the limit, and of the models passed over before the one that failed (2026-12-23)', async (t) => {
  // Found in review on 2026-12-23: a cut answer spent up to the limit at the provider and the turn was written with 0; what the models before it spent was lost with the failure.
  const cut = Object.assign(new LlmError('shape', "the model's answer was truncated", 200), { spent: { inputTokens: 900, outputTokens: 2048 } });
  const set = setup(t, [
    { id: 'first', replies: [{ text: PLAN_OF('巡检记录'), inputTokens: 40_000, outputTokens: 1_000 }, { text: '   ', inputTokens: 4_000, outputTokens: 1_000 }] },
    { id: 'last', replies: [{ fail: cut }] },
  ]);
  const { kept } = await asked(set, { question: QUESTION });
  assert.deepEqual([kept.status, kept.error, kept.modelId, kept.inputTokens, kept.outputTokens], ['failed', 'too long', 'last', 44_900, 4048]);
  assert.deepEqual(set.jobs().map((one) => [one.status, one.modelId, one.inputTokens, one.outputTokens, one.error]), [
    ['ok', 'first', 40_000, 1_000, ''],
    ['invalid', 'first', 4_000, 1_000, 'the answer was of no use'],
    ['error', 'last', 900, 2048, 'shape'],
  ]);
  // The day counts it: under the smallest allowance of a day (fifty thousand), but with no room for what the next call may cost, the next turn is stopped before any call.
  set.store.setSettings({ dailyTokens: 50_000 });
  assert.deepEqual(set.engine.today(), { asks: 0, tokens: 48_948, limit: { asks: 50, tokens: 50_000 } });
  const stopped = await asked(set, { question: QUESTION });
  assert.deepEqual([stopped.kept.status, stopped.kept.error, set.jobs().length], ['failed', 'ask limit', 3]);
});

test('a model that is not the last answers a lookup with nothing usable: it is passed over, what it spent is written, and the next model’s answer is the turn’s (2026-12-23)', async (t) => {
  // Found in review on 2026-12-23: the two-model tests covered the plan and a summary, never the check of a lookup's answer.
  const set = setup(t, [
    { id: 'first', replies: [{ text: PLAN_OF('巡检记录') }, { text: '{"a":1}', inputTokens: 700, outputTokens: 300 }] },
    { id: 'last', replies: [{ text: ANSWER, inputTokens: 600, outputTokens: 80 }] },
  ]);
  const { kept } = await asked(set, { question: QUESTION });
  assert.deepEqual([kept.status, kept.modelId, kept.answer, kept.inputTokens, kept.outputTokens], ['done', 'last', ANSWER, 1400, 430]);
  assert.deepEqual(set.jobs().map((one) => [one.status, one.modelId, one.inputTokens, one.error]), [
    ['ok', 'first', 100, ''],
    ['invalid', 'first', 700, 'the answer was of no use'],
    ['ok', 'last', 600, ''],
  ]);
});

test('through the real chain and the real client: an answer cut by the limit fails the turn, and what the provider says was spent is written on the call and on the turn (2026-12-23)', async (t) => {
  // Found in review on 2026-12-23: the stand-in chain of the other tests could not see this one, so it goes through the two real pieces.
  const db = migrated();
  t.after(() => db.close());
  writeCorpus(db);
  const sent = [];
  const said = (content, finish, usage) =>
    new Response(JSON.stringify({ id: 'chatcmpl-made-up', object: 'chat.completion', created: 1765476000, model: 'Qwen4-made-up', choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: finish }], usage }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  const client = createLlm({
    baseUrl: 'https://home.example',
    apiKey: 'a-made-up-key',
    model: 'Qwen4-made-up',
    apiStyle: 'openai',
    fetch: async (url, init) => {
      const user = JSON.parse(init.body).messages.at(-1).content;
      sent.push(user);
      // The plan is answered whole; the answer is cut by the limit of the output, and says what it spent.
      return user.includes('编号的消息：') ? said('周编造要你把巡检记录', 'length', { prompt_tokens: 650, completion_tokens: 1024, total_tokens: 1674 }) : said(PLAN_OF('巡检记录'), 'stop', { prompt_tokens: 200, completion_tokens: 50, total_tokens: 250 });
    },
  });
  const chain = createModelChain({ steps: () => [{ id: 'home', model: 'Qwen4-made-up', baseUrl: 'https://home.example', ask: client.ask }] });
  const store = createAskStore(db);
  const engine = createAskEngine({ db, chain, store, logger: { info() {}, warn() {}, error() {} }, hub: { publish() {} }, now: () => FIXED_NOW });
  t.after(() => engine.stop());
  const { turn } = engine.ask({ threadId: null, question: QUESTION, request: LOOKUP });
  for (let index = 0; index < 100 && (engine.state().busy || engine.state().queued > 0); index += 1) await tick();
  const kept = store.turn(turn.id);
  assert.deepEqual([sent.length, kept.status, kept.error, kept.inputTokens, kept.outputTokens], [2, 'failed', 'too long', 850, 1074]);
  assert.deepEqual(
    db
      .prepare('SELECT status, input_tokens AS inputTokens, output_tokens AS outputTokens, error FROM ai_jobs ORDER BY id')
      .all()
      .map((row) => ({ ...row })),
    [
      { status: 'ok', inputTokens: 200, outputTokens: 50, error: '' },
      { status: 'error', inputTokens: 650, outputTokens: 1024, error: 'shape' },
    ],
  );
});

/** A draft a stand-in writes from the facts it is given: a line a number it cites, the first words of that fact, and the numbers last. */
const draftCiting =
  (numbers) =>
  ({ user }) => {
    const line = (n) => user.split('\n').find((one) => one.startsWith(`${n}. `));
    return ['完成：', ...numbers.map((n) => `${line(n).slice(`${n}. `.length, `${n}. `.length + 10)}[${n}]`), '数字：略[1]'].join('\n');
  };
/** What a stand-in that only copies is given as the draft before it. */
const draftGiven = ({ user }) => user.split('\n\n').find((one) => one.startsWith('上一稿：')).slice('上一稿：'.length);
/** Of a summary's facts, those its answer cites: where each stands and its number. */
const citedFacts = (turn) => turn.sources.facts.filter((fact) => turn.sources.cited.includes(fact.n)).map((fact) => `${fact.group}\n${fact.id}`).sort();

test('a revision is given the draft with its numbers put on the facts as they are numbered now: what came in between moves no citation onto another fact (2026-12-23)', async (t) => {
  // Found in review on 2026-12-23: the facts were gathered anew for a revision while the draft kept the numbers of the first time.
  const set = setup(t, one([{ text: draftCiting([2, 3]) }, { text: draftGiven }]));
  const first = await asked(set, { question: '', request: SUMMARY });
  assert.deepEqual([first.kept.status, [...first.kept.sources.cited].sort()], ['done', [1, 2, 3]]);
  // A to-do that was open is finished before the revision: it is the newest finished, and every fact after it has another number.
  const open = first.kept.sources.facts.find((fact) => fact.group === 'open');
  set.db.prepare("INSERT INTO todo_events (todo_id, action, at) VALUES (?, 'done', ?)").run(open.id, FIXED_NOW);
  const { kept } = await asked(set, { threadId: first.kept.threadId, question: '再短一点', request: { kind: 'summary' } });
  // The draft in the prompt cites 3 and 4 now; and the revision, which copied it, cites the two to-dos the draft cited.
  assert.match(set.chain.asked[1].user, /\[3\]\n[^\n]*\[4\]\n/u);
  assert.deepEqual([citedFacts(kept), [...kept.sources.cited].sort()], [citedFacts(first.kept), [1, 3, 4]]);
});

test('the draft given to a revision: a fact that stands in another group now has that number, one that is gone has none, and full-width digits are read all the same (2026-12-23)', async (t) => {
  const set = setup(t, one([{ text: draftGiven }]));
  const facts = summaryFacts(set.db, { since: momentOf(SUMMARY.since), until: momentOf(SUMMARY.until) + 86_400_000, now: FIXED_NOW, excluded: [] });
  const open = facts.lines.find((one) => one.group === 'open');
  const finished = facts.lines.find((one) => one.group === 'finished');
  // The numbers the facts have now are not those the draft was written with.
  assert.ok(open.n !== 2 && finished.n !== 7);
  const thread = set.store.makeThread({ kind: 'summary', title: '总结', now: FIXED_NOW });
  const first = set.store.addTurn(thread, { question: '', request: SUMMARY, now: FIXED_NOW });
  set.store.updateTurn(first, {
    status: 'done',
    answer: '完成：甲[７]\n在做：乙[2]\n需要协调：丙[9]\n数字：略[1]',
    error: '',
    searched: 0,
    modelId: 'abc123',
    model: '编造的 abc123',
    inputTokens: 0,
    outputTokens: 0,
    tookMs: 1,
    sources: { numbers: {}, facts: [{ n: 1, group: 'numbers', kind: 'numbers', id: null }, { n: 2, group: 'open', kind: 'todo', id: open.id }, { n: 7, group: 'finished', kind: 'todo', id: finished.id }, { n: 9, group: 'finished', kind: 'todo', id: 999_999 }], cited: [7, 2, 9, 1], unmarked: 0, brought: {} },
  });
  const { kept } = await asked(set, { threadId: thread, question: '再短一点', request: { kind: 'summary' } });
  assert.equal(kept.answer, `完成：甲[${finished.n}]\n在做：乙[${open.n}]\n需要协调：丙\n数字：略[1]`);
  // What the revision cites leads to the facts the draft's numbers meant.
  assert.deepEqual(citedFacts(kept).sort(), ['numbers\nnull', `finished\n${finished.id}`, `open\n${open.id}`].sort());
});

test('a first summary that failed, asked again, is written as a first draft: no empty 「上一稿」 is given, and the note is the note (2026-12-23)', async (t) => {
  // Found in review on 2026-12-23: the turn that asks a failed first one again is not the first of its thread, and was prompted as a revision of nothing.
  const set = setup(t, one([{ fail: new LlmError('network', 'the model could not be reached (ECONNREFUSED)') }, { text: '完成：这段时间没有。[1]\n在做：这段时间没有。\n接下来：这段时间没有。\n需要协调：这段时间没有。\n数字：略[1]' }]));
  const first = await asked(set, { question: '给领导看', request: SUMMARY });
  assert.equal(first.kept.status, 'failed');
  const { kept } = await asked(set, { threadId: first.kept.threadId, question: '给领导看', request: { ...SUMMARY, retryOf: first.kept.id } });
  // The call that failed is not among the calls the stand-in answered: the retry's is the last.
  const user = set.chain.asked.at(-1).user;
  assert.deepEqual([kept.status, kept.request.retryOf, user.includes('上一稿：'), user.includes('第一轮的补充：给领导看')], ['done', first.kept.id, false, true]);
});

test('no model could plan and the question has no two characters to pair: the answer is the fallback’s own, not the one for a question that is not a lookup (2026-12-23)', async (t) => {
  // Found in review on 2026-12-23: the turn was answered 「这个我只能在消息里查。」, the sentence for a model that says the question is not about messages.
  const set = setup(t, one([{ text: '好的' }]));
  const { kept } = await asked(set, { question: '发了吗' });
  assert.deepEqual([kept.status, kept.answer, kept.request.fallback], ['done', FALLBACK_NOT_FOUND_TEXT, true]);
});

test('a turn that cannot be read when its time comes is let go: the engine is not left busy, and the turn after it is answered (2026-12-23)', async (t) => {
  // Found in review on 2026-12-23: the worker read its turn before its try; a throw there skipped the end that lets the next turn start.
  const set = setup(t, one([{ text: PLAN_OF('巡检记录') }, { text: ANSWER }, { text: PLAN_OF('巡检记录') }, { text: ANSWER }]));
  const read = set.store.turn.bind(set.store);
  let reads = 0;
  // The first turn is read once when it is kept (by ask) and once when its time comes: the second read fails.
  set.store.turn = (id) => {
    reads += 1;
    if (reads === 2) throw new Error('the database is closed for a moment');
    return read(id);
  };
  const first = set.engine.ask({ threadId: null, question: QUESTION, request: LOOKUP });
  await set.untilIdle();
  assert.deepEqual([set.engine.state(), set.store.turn(first.turn.id).status], [{ busy: false, queued: 0 }, 'waiting']);
  // The turn itself is left as it stands, still waiting (a read that fails is a database that is closing: the next start writes it, as at a restart); the engine goes on.
  const second = await asked(set, { question: QUESTION });
  assert.deepEqual([second.kept.status, second.kept.answer], ['done', ANSWER]);
});

test('a search with days that finds nothing in them and something without: the answering model is told so, and the turn keeps that it was (2026-12-23)', async (t) => {
  // Found in review on 2026-12-23: the finding said it and nobody read it, though the design and the handbook promise the sentence.
  const set = setup(t, one([{ text: PLAN_OF('巡检记录', { since: '2026-12-01', until: '2026-12-01' }) }, { text: ANSWER }, { text: PLAN_OF('值班表') }, { text: ANSWER }]));
  const { kept } = await asked(set, { question: '12月1日谁提到巡检记录' });
  assert.ok(set.chain.asked[1].user.includes(DAY_MISS_NOTE), 'the model is told that the days asked of held nothing');
  assert.deepEqual([kept.status, kept.request.dates, kept.request.dayMiss], ['done', { since: '2026-12-01', until: '2026-12-01' }, true]);
  // A search that was given no days is not told of days.
  const dated = await asked(set, { question: '12月14日谁提到值班表' });
  assert.deepEqual([dated.kept.status, dated.kept.request.dates, dated.kept.request.dayMiss, set.chain.asked[3].user.includes(DAY_MISS_NOTE)], ['done', null, undefined, false]);
});

test('what a message says in another place (the message it replies to, the words of its picture, what its link says) is sent to the model with the message (2026-12-23)', async (t) => {
  // Found in review on 2026-12-23: the corpus had no such message, so nothing showed that these words reach the model.
  const set = setup(t, one([{ text: JSON.stringify({ searches: [{ words: ['钥匙'] }, { words: ['蓝色文件夹'] }, { words: ['设备维护排班表'] }] }) }, { text: ANSWER }]));
  const { kept } = await asked(set, { question: '钥匙放在哪里，门禁卡登记在哪，十一月的设备维护排班表有吗' });
  const user = set.chain.asked[1].user;
  assert.deepEqual([kept.status, kept.searched], ['done', 3]);
  for (const said of ['引用：吴编造：归档的钥匙放在综合室第三个抽屉', '图片上的字：机房门禁卡登记在蓝色文件夹', '链接：十一月设备维护排班表 — 信息中心']) {
    const line = user.split('\n').find((one) => one.includes(said));
    assert.ok(line !== undefined, said);
    assert.match(line, /^\[\d+\]/u, `${said} stands in a numbered line`);
  }
});

test('the format the owner saved is the format the model is asked with, for a first draft and for a revision (2026-12-23)', async (t) => {
  // Found in review on 2026-12-23: no test set a format; the line that reads it could have been lost with every test green.
  const set = setup(t, one([{ text: '完成：这段时间没有。[1]' }, { text: '完成：这段时间没有。[1]' }]));
  set.store.setSettings({ format: '三段：完成、在做、需要协调。每段不超过两句话，给领导看。' });
  const first = await asked(set, { question: '', request: SUMMARY });
  const formatAsked = (user) => user.split('\n\n').find((one) => one.startsWith('格式要求（只管形式）：'));
  assert.deepEqual([first.kept.status, formatAsked(set.chain.asked[0].user)], ['done', '格式要求（只管形式）：\n三段：完成、在做、需要协调。每段不超过两句话，给领导看。']);
  const { kept } = await asked(set, { threadId: first.kept.threadId, question: '再短一点', request: { kind: 'summary' } });
  assert.deepEqual([kept.status, formatAsked(set.chain.asked[1].user)], ['done', '格式要求（只管形式）：\n三段：完成、在做、需要协调。每段不超过两句话，给领导看。']);
});
