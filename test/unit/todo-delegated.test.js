import test from 'node:test';
import assert from 'node:assert/strict';
import { createTodoEngine } from '../../src/todo/engine.js';
import { LlmError } from '../../src/todo/llm.js';
import { SAID_YES, confirmTodo, createTodo, doneTodo, ignoreTodo, mergeTodo, reopenTodo, undoTodo } from '../../src/todo/store.js';
import { fingerprintOf } from '../../src/todo/rules.js';
import { migrated } from '../helpers.js';
import { makeSeeder } from '../helpers/seed.js';

/**
 * Work the owner gives to other people (2026-12-19). The owner's own messages are read too; those that read as work
 * given to somebody are asked of the model in a batch of their own; what the model reads of them waits in 待确认
 * with the name of whom it was given to, and on the owner's "是" becomes work given out, to be closed by the owner
 * alone. The clock stands at Friday, 2026-12-19, ten in the morning.
 */

const NOW = new Date(2026, 11, 19, 10, 0).getTime();
const MINUTE = 60 * 1000;
const ASK = '请于本周五17:00前提交报表';
const GIVEN = '@张三 请于明天17:00前提交整改报告';
const GIVEN_IN_WORDS = '李四，你负责汇总数据，周五前交给我';

function setup(options = {}) {
  const db = migrated();
  const seed = makeSeeder(db);
  const me = seed.person('林远', { self: true, dept: '编造的部门' });
  const colleague = seed.person('Colleague');
  const zhang = seed.person('张三');
  const li = seed.person('李四');
  const group = seed.conversation({ title: 'Work', type: 'group' });
  const single = seed.conversation({ title: 'Direct', type: 'single', peer: colleague });
  const appBox = seed.conversation({ title: 'Notices', type: 'app' });
  const elsewhere = seed.conversation({ title: 'Elsewhere', type: 'group' });
  const calls = [];
  const events = [];
  let clock = NOW;
  const good = (items) => items.map((item) => ({ id: item.id, needs: true, kind: '上报', title: item.said.slice(0, 8), confidence: 0.95, dueText: '', reason: 'r', basis: '' }));
  // A model that can always be asked, as the chain says it can.
  const llm = {
    ready: () => true,
    ask: async ({ system, user }) => {
      const items = JSON.parse(user).items;
      calls.push({ system, items });
      const out = await (options.answer ?? (() => undefined))(items, calls.length);
      if (out instanceof Error) throw out;
      return { text: typeof out === 'string' ? out : JSON.stringify({ items: out ?? good(items) }), inputTokens: 100, outputTokens: 50, tookMs: 5, model: 'glm-5.4' };
    },
  };
  const config = { ai: { baseUrl: 'https://model.invalid', model: 'glm-5.4', apiKey: 'k', timeoutMs: 1000, maxTokens: 2048, dailyCallCap: options.dailyCallCap ?? 30, dailyTokenCap: 200000, batchTokens: 6000, batchItems: options.batchItems ?? 10, intervalMinutes: 10 } };
  const engine = createTodoEngine({ db, config, llm, now: () => clock, publish: (event, data) => events.push({ event, data }), logger: { info() {}, warn() {}, error() {} } });
  const say = (conv, text, extra = {}) => seed.message(conv, { text, from: colleague, at: clock - 60000, ...extra });
  const sayOwn = (conv, text, extra = {}) => seed.message(conv, { text, from: me, at: clock - 60000, ...extra });
  const candidates = () =>
    db
      .prepare('SELECT message_id AS id, rule_score AS score, tier, attempts, errors, decided_at AS decidedAt, todo_id AS todoId, assignee, others, model_json AS modelJson FROM candidate_log ORDER BY message_id')
      .all()
      .map((row) => ({ ...row }));
  const todos = () => db.prepare('SELECT id, title, status, tier, assignee, due_at AS dueAt, evidence_at AS evidenceAt FROM todos ORDER BY id').all().map((row) => ({ ...row }));
  const evidence = (id) => db.prepare("SELECT action, reason, at, message_id AS messageId FROM todo_events WHERE todo_id = ? AND action = 'evidence' ORDER BY id").all(id).map((row) => ({ ...row }));
  const set = (key, value) => db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  const move = (ms) => { clock += ms; };
  return { db, engine, calls, events, say, sayOwn, candidates, todos, evidence, set, move, me, colleague, zhang, li, group, elsewhere, single, appBox };
}

test("the owner's own messages are read too: those that read as a word to somebody are candidates, and the model says which are work given out", async () => {
  const { engine, candidates, calls, sayOwn, group, single, appBox } = setup({ batchItems: 20 });
  const given = sayOwn(group, GIVEN);
  const inWords = sayOwn(single, GIVEN_IN_WORDS);
  const thanks = sayOwn(single, '收到，谢谢');
  // In a direct chat whatever the owner asks is asked of the one other person, a task of his own included: it is a
  // candidate, and the model says which it is.
  const direct = sayOwn(single, '请于明天17:00前提交整改报告');
  const ownTask = sayOwn(single, '我明天把材料发给综合组');
  // A name that opens the message, a body of people, and a report that is the object of the ask.
  const named = sayOwn(group, '张三，请于明天17:00前提交整改报告');
  const namedWithColon = sayOwn(group, '张三：下周五前提交月报');
  const everybody = sayOwn(group, '各部门请于明天17:00前报送材料');
  const weekly = sayOwn(group, '@张三 请于明天17:00前提交周报');
  // A report sent round is a candidate too: the rule book's words for what is no to-do do not vet the owner's own
  // words, for 「请提交周报」 is an ordinary dispatch. Which of the two it is, the model says.
  const sentRound = sayOwn(group, '@各位 本周周报已发，请查收');
  // A notice in a group, turned to nobody: no candidate, and not asked.
  const notice = sayOwn(group, '今天下午三点开会讨论预算');
  // Everyday talk in a direct chat that names a day is a candidate, and is asked (decided on 2026-12-19, on a count
  // over two weeks of the real base and on what the model said of made-up lines): the model turned 「明天见」 and the
  // like away every time, while the asks that stand without a doing word of the book's (「周报明天中午前给我」,
  // 「下周一前交值班表」) were read as work given out every time. A doing word asked for there would lose those.
  const seeYou = sayOwn(single, '明天见');
  const ownErrand = sayOwn(single, '这事我明天处理');
  const revoked = sayOwn(group, GIVEN, { revoked: true });
  const inBox = sayOwn(appBox, GIVEN);
  await engine.run();
  const asked = [given, inWords, direct, ownTask, named, namedWithColon, everybody, weekly, sentRound, seeYou, ownErrand];
  const tierOf = (id) => candidates().find((row) => row.id === id)?.tier;
  assert.deepEqual(
    asked.map((id) => [id, tierOf(id)]),
    asked.map((id) => [id, 'send']),
    'a doing word or a time, and somebody turned to by the mark, by a word, by a name that opens the message, by a body of people, or by the direct chat itself, where a line that names a day is asked too',
  );
  assert.deepEqual([tierOf(thanks), tierOf(notice)], ['none', 'none'], 'a thanks is no candidate; nor is a notice in a group, turned to nobody');
  assert.deepEqual(calls[0].items.map((item) => item.id).slice().sort(), asked.slice().sort(), 'each of them is asked of the model, once, in a batch of their own');
  assert.equal(calls.length, 1);
  assert.ok(![revoked, inBox].some((id) => candidates().some((row) => row.id === id)));
});

test('an own message whose words were said to be no to-do before is not a candidate again', async () => {
  const { engine, candidates, sayOwn, single, db } = setup();
  // The owner's own words are kept apart on the list, under a mark of their own.
  db.prepare('INSERT INTO todo_blacklist (fingerprint, at) VALUES (?, ?)').run(`own:${fingerprintOf(GIVEN)}`, NOW);
  const again = sayOwn(single, GIVEN);
  const fresh = sayOwn(single, GIVEN_IN_WORDS);
  await engine.run();
  assert.deepEqual(candidates().map((row) => [row.id, row.tier]), [
    [again, 'none'],
    [fresh, 'send'],
  ]);
});

test('an own message whose words arrive after it was scored is read again as the owner’s own: a dispatch is asked in the owner’s batch', async () => {
  const { engine, calls, candidates, sayOwn, group, db, move } = setup();
  // Sent empty, as an encrypted one is, and filled in afterwards with a dispatch.
  const late = sayOwn(group, '');
  await engine.run();
  assert.equal(candidates()[0]?.tier, 'none');
  db.prepare('UPDATE messages SET text = ?, synced_at = ? WHERE id = ?').run(GIVEN, NOW + 1000, late);
  move(MINUTE);
  await engine.run();
  assert.deepEqual([candidates()[0].tier, calls.length, calls[0].items[0].fromMe], ['send', 1, true], "read as the owner's own, and asked as his own");
});

test('when the reading of the owner’s own messages began is written once: a dispatch is read by a round ten minutes later', async () => {
  const { engine, candidates, sayOwn, group, move } = setup();
  await engine.run();
  const given = sayOwn(group, GIVEN);
  move(10 * MINUTE);
  await engine.run();
  assert.equal(candidates().find((row) => row.id === given)?.tier, 'send', 'eleven minutes old by then, and read all the same: the floor does not move with the rounds');
});

test("an own message sent before the reading of the owner's own messages began is not looked at", async () => {
  const { engine, candidates, sayOwn, single, set } = setup();
  // The reading began at the clock's now, with five minutes of room for what was sent while the workbench was down.
  set('todo.ownSince', String(NOW));
  const earlier = sayOwn(single, GIVEN, { at: NOW - 10 * MINUTE });
  const justBefore = sayOwn(single, GIVEN, { at: NOW - 2 * MINUTE });
  await engine.run();
  assert.deepEqual(candidates().map((row) => row.id), [justBefore]);
  assert.notEqual(earlier, justBefore);
});

test("work the owner gives out is asked of the model in a batch of its own, and what the model reads of it waits in 待确认 with whom it was given to", async () => {
  const read = (items, count) =>
    count === 2
      ? items.map((item) => ({ id: item.id, needs: true, kind: '交付', title: '提交整改报告', due: '2026-12-20T17:00', dueText: '明天17:00前', confidence: 0.9, assignee: '张三', reason: '让张三明天交', basis: '请于明天17:00前提交整改报告' }))
      : undefined;
  const { db, engine, calls, todos, candidates, say, sayOwn, single, group } = setup({ answer: read });
  say(single, ASK);
  sayOwn(group, GIVEN);
  await engine.run();
  assert.equal(calls.length, 2, "the recipient's own to-dos are asked first, then what the owner gave out, never in one call");
  assert.deepEqual(calls[1].items.map((item) => [item.fromMe, item.sender, item.chat]), [[true, '我', '群聊']]);
  assert.deepEqual(
    todos().map((todo) => [todo.title, todo.status, todo.assignee, todo.tier]),
    [
      ['请于本周五17:', 'pending', '', 'high'],
      ['提交整改报告', 'pending', '张三', 'high'],
    ],
    "the owner's own to-do waits as before; the work given out waits beside it, named",
  );
  assert.equal(todos()[1].dueAt, new Date(2026, 11, 20, 17, 0).getTime(), 'read against the time the owner said it');
  assert.equal(candidates().find((row) => row.assignee === '张三').todoId, todos()[1].id);
  // The owner's "是" makes it work given out, running; only the owner's own word closes it.
  confirmTodo(db, todos()[1].id, { now: NOW });
  assert.equal(todos()[1].status, 'active');
  doneTodo(db, todos()[1].id, { now: NOW + MINUTE });
  assert.equal(todos()[1].status, 'done');
});

test('of the owner’s own message the model writes ownerIsMe false, as the prompt tells it to: that is work given out, never somebody else’s business', async () => {
  // The prompt's own words to the model: of a message the recipient sent, ownerIsMe is always false, and what is
  // asked is whether work was given out, and to whom.
  const read = (items) => items.map((item) => ({ id: item.id, needs: true, ownerIsMe: false, title: '提交整改报告', confidence: 0.9, assignee: '张三', basis: '请于明天17:00前提交整改报告' }));
  const { engine, todos, candidates, sayOwn, group } = setup({ answer: read });
  sayOwn(group, GIVEN);
  await engine.run();
  assert.deepEqual(todos().map((todo) => [todo.status, todo.assignee]), [['pending', '张三']], 'work given out, waiting for the owner');
  assert.deepEqual([candidates()[0].todoId, candidates()[0].others], [todos()[0].id, 0], 'and not a record of somebody else\'s task');
});

test("a high one does not start running by itself, though automatic confirming is on", async () => {
  const { db, engine, todos, sayOwn, group, set } = setup({
    answer: (items) =>
      items.map((item) =>
        item.said.includes('后天') ? { id: item.id, needs: true, title: '提交演练清单', confidence: 0.98, assignee: '李四', basis: '请于后天17:00前提交演练清单' } : { id: item.id, needs: true, kind: '交付', title: '提交整改报告', confidence: 0.98, assignee: '张三', basis: '请于明天17:00前提交整改报告' },
      ),
  });
  set('todo.autoActive', 'true');
  sayOwn(group, GIVEN);
  await engine.run();
  assert.deepEqual(todos().map((todo) => [todo.status, todo.assignee, todo.tier]), [['pending', '张三', 'high']]);
  // As sure as sure gets, the rules and the model agreeing: it still waits for the owner.
  const surer = sayOwn(group, '@李四 请于后天17:00前提交演练清单');
  await engine.run();
  assert.ok(db.prepare('SELECT rule_score AS score FROM candidate_log WHERE message_id = ?').get(surer).score >= 0.85, 'read as said straight to somebody, the rules alone find the owner\'s own words as sure as this');
  assert.deepEqual(todos().map((todo) => [todo.status, todo.assignee, todo.tier]), [
    ['pending', '张三', 'high'],
    ['pending', '李四', 'high'],
  ]);
});

test("an own message the model does not read as work given out, or reads as one without a name, makes no to-do; the record is kept", async () => {
  const read = (items, count) => (count === 1 ? items.map((item, index) => (index === 0 ? { id: item.id, needs: false, reason: '是通知' } : { id: item.id, needs: true, title: '跟进材料', confidence: 0.9, assignee: '', reason: '没说交给谁' })) : undefined);
  const { engine, calls, todos, candidates, sayOwn, group } = setup({ answer: read });
  const notice = sayOwn(group, '@各位 下周一一早集合，请勿迟到');
  const nameless = sayOwn(group, '@大家 明天把材料交上来');
  await engine.run();
  assert.equal(calls.length, 1, 'both are asked in one call, and nothing else is');
  assert.deepEqual(todos(), []);
  assert.deepEqual(
    candidates().map((row) => [row.id === notice, row.decidedAt !== null, row.todoId, JSON.parse(row.modelJson ?? '{}').needs]),
    [[true, true, null, false], [false, true, null, true]],
    'decided with no to-do, and what the model said kept',
  );
});

test('when the model cannot be asked, an own candidate is decided with no to-do and never falls to a rule to-do', async () => {
  const { engine, todos, candidates, say, sayOwn, single, group, move } = setup({ answer: () => new LlmError('network', 'gone') });
  say(single, ASK);
  const own = sayOwn(group, GIVEN);
  await engine.run();
  move(10 * MINUTE);
  await engine.run();
  move(10 * MINUTE);
  await engine.run();
  assert.deepEqual(todos().map((todo) => todo.tier), ['rule'], "the colleague's message falls to the rules; the owner's own message falls to nothing");
  assert.deepEqual(candidates().map((row) => [row.id === own, row.errors, row.decidedAt !== null, row.todoId]), [[false, 3, true, 1], [true, 3, true, null]]);
});

test('the same words given to two people are two pieces of work, and work given out is never the same as a to-do of the owner’s own', async () => {
  const words = '请周五17:00前提交整改报告';
  // The model says each was given to whoever is named before the words.
  const read = (items, count) => (count > 1 ? items.map((item) => ({ id: item.id, needs: true, title: '提交整改报告', confidence: 0.9, assignee: item.said.includes('李四') ? '李四' : '张三', basis: words })) : undefined);
  const { db, engine, todos, say, sayOwn, single, group } = setup({ answer: read });
  say(single, words);
  const toZhang = sayOwn(group, `@张三 ${words}`);
  await engine.run();
  // The fingerprint leaves the name out, so the three read alike: they are still three.
  assert.deepEqual(todos().map((todo) => todo.assignee), ['', '张三'], "the colleague's message is the owner's to-do; the owner's own words to 张三 are work given out");
  sayOwn(group, `@李四 ${words}`);
  await engine.run();
  assert.deepEqual(todos().map((todo) => todo.assignee), ['', '张三', '李四'], 'the same words to somebody else are another piece of work');
  const sources = () => db.prepare('SELECT count(*) AS n FROM todo_sources WHERE todo_id = ?').get(todos()[1].id).n;
  assert.equal(sources(), 1);
  sayOwn(group, `@张三 ${words}`);
  await engine.run();
  assert.deepEqual([todos().length, sources()], [3, 2], 'the same words to the same person again are the same piece of work, said twice');
  assert.equal(toZhang, todos()[1].id);
});

test('in the context around a message, one the owner sent says so', async () => {
  const { engine, calls, say, sayOwn, single } = setup();
  sayOwn(single, '我先说一下背景');
  say(single, ASK);
  await engine.run();
  assert.equal(calls[0].items[0].before.some((one) => one.sender === '我'), true, "the owner's own message beside it is not sent under the owner's name");
});

test('what the owner says of work he gave out is not counted for or against him as a sender', async () => {
  const read = (items) => items.map((item) => ({ id: item.id, needs: true, title: '提交整改报告', confidence: 0.9, assignee: '张三', basis: '请于明天17:00前提交整改报告' }));
  const { db, engine, todos, sayOwn, group, me } = setup({ answer: read });
  sayOwn(group, GIVEN);
  sayOwn(group, GIVEN.replace('明天', '后天'));
  await engine.run();
  assert.equal(todos().length, 2);
  const saidOfMe = () => db.prepare('SELECT confirmed, false_alarms FROM senders_stats WHERE sender_id = ?').get(me);
  confirmTodo(db, todos()[0].id, { now: NOW });
  doneTodo(db, todos()[0].id, { now: NOW });
  ignoreTodo(db, todos()[1].id, 'not_mine', { now: NOW });
  assert.equal(saidOfMe(), undefined, 'the owner is not a sender to be counted for saying yes and no to his own assignments');
});

/** A round in which the model reads every message the owner sent as work given to 张三, and nothing else as anything. */
const TO_ZHANG = (items) =>
  items.map((item) => (item.fromMe ? { id: item.id, needs: true, title: '提交整改报告', confidence: 0.9, assignee: '张三', basis: '请于明天17:00前提交整改报告' } : { id: item.id, needs: false }));
const SAID_DONE = '整改报告已经提交了';

/** Work given to 张三 in the group, confirmed by the owner: the state every test of evidence starts from. */
async function givenAndConfirmed() {
  const one = setup({ answer: TO_ZHANG });
  one.sayOwn(one.group, GIVEN);
  await one.engine.run();
  const [given] = one.todos();
  confirmTodo(one.db, given.id, { now: NOW });
  one.move(MINUTE);
  return { ...one, given };
}

test('when the person work was given to says it is done, in the conversation where it was given, the word is kept as evidence and the owner is told; nothing closes by itself', async () => {
  const { db, engine, events, evidence, say, sayOwn, todos, move, group, elsewhere, zhang, li, given } = await givenAndConfirmed();
  // Said by somebody else, in another conversation, or without saying it is done: none of it is evidence.
  say(group, SAID_DONE, { from: li, at: NOW + MINUTE });
  say(elsewhere, SAID_DONE, { from: zhang, at: NOW + MINUTE });
  say(group, '收到，明天交', { from: zhang, at: NOW + MINUTE });
  // A question about it is not a word that it is done, though it has the completed form in it.
  say(group, '整改报告搞定了没', { from: zhang, at: NOW + MINUTE });
  move(MINUTE);
  await engine.run();
  assert.deepEqual([evidence(given.id), todos()[0].evidenceAt, events.filter((one) => one.event === 'todo.evidence')], [[], null, []]);
  // The word itself, from 张三, in the group where it was given.
  const word = say(group, SAID_DONE, { from: zhang, at: NOW + 2 * MINUTE });
  const file = say(group, '', { from: zhang, at: NOW + 2 * MINUTE, attachments: [{ kind: 'file', name: '整改报告.docx', size: 2048 }] });
  move(MINUTE);
  await engine.run();
  assert.deepEqual([todos()[0].status, todos()[0].evidenceAt], ['active', NOW + 3 * MINUTE], 'the work is still open, and says when the other side last said it was done');
  assert.deepEqual(evidence(given.id).map((one) => [one.reason, one.messageId]), [
    ['对方说已完成', word],
    ['对方发来了文件', file],
  ]);
  // What the shell is told says who, of what, and what was said.
  assert.deepEqual(events.filter((one) => one.event === 'todo.evidence').map((one) => one.data), [
    { id: given.id, title: '提交整改报告', assignee: '张三', reason: '对方说已完成' },
    { id: given.id, title: '提交整改报告', assignee: '张三', reason: '对方发来了文件' },
  ]);
  // The same message is not kept twice.
  db.prepare('DELETE FROM todo_state WHERE channel = ?').run('wecom');
  move(MINUTE);
  await engine.run();
  assert.equal(evidence(given.id).length, 2, 'a message already kept is not kept again');
  // Another saying it is done is kept too, and is the latest. More messages follow it in the channel than one batch
  // holds (two hundred are read at a time): what was told of the first batch is not told again of the second.
  const again = say(group, '已经完成了', { from: zhang, at: NOW + 4 * MINUTE });
  for (let index = 0; index < 200; index += 1) sayOwn(group, `知道了 ${index}`, { at: NOW - 120 * MINUTE });
  move(MINUTE);
  await engine.run();
  assert.deepEqual([evidence(given.id).length, evidence(given.id).at(-1).messageId, todos()[0].evidenceAt], [3, again, NOW + 5 * MINUTE]);
  assert.equal(events.filter((one) => one.event === 'todo.evidence').length, 3, 'said once, in the batch that read it, and not again in the next batch');
  // Once the owner has closed it, a word that it is done is nothing to keep.
  doneTodo(db, given.id, { now: NOW + 5 * MINUTE });
  say(group, SAID_DONE, { from: zhang, at: NOW + 6 * MINUTE });
  move(MINUTE);
  await engine.run();
  assert.deepEqual([evidence(given.id).length, todos()[0].status], [3, 'done']);
});

test('with several pieces of one person’s work open in one conversation, a word that it is done is kept for the piece it speaks of, and for the latest one where it speaks of none', async () => {
  const read = (items) =>
    items.map((item) => (item.said.includes('台账') ? { id: item.id, needs: true, title: '核对台账', confidence: 0.9, assignee: '张三', basis: '核对台账' } : { id: item.id, needs: true, title: '提交整改报告', confidence: 0.9, assignee: '张三', basis: '请于明天17:00前提交整改报告' }));
  const one = setup({ answer: read });
  one.sayOwn(one.group, GIVEN);
  one.move(MINUTE);
  one.sayOwn(one.group, '@张三 请周五前核对台账');
  await one.engine.run();
  const [report, ledger] = one.todos();
  confirmTodo(one.db, report.id, { now: NOW });
  confirmTodo(one.db, ledger.id, { now: NOW });
  const kept = () => [report, ledger].map((piece) => one.evidence(piece.id).length);
  let at = NOW + MINUTE;
  const heard = async (text, extra = {}) => {
    at += MINUTE;
    one.say(one.group, text, { from: one.zhang, at, ...extra });
    one.move(MINUTE);
    await one.engine.run();
  };
  assert.deepEqual(kept(), [0, 0]);
  // The word names the report: it is kept for that piece alone, though a short run like "提交" is in both titles.
  await heard('整改报告已经提交了');
  assert.deepEqual(kept(), [1, 0]);
  // A word that names neither is kept for the latest given only: an answer most often answers the last ask.
  await heard('搞定了');
  assert.deepEqual(kept(), [1, 1]);
  // Two characters in common are not enough to name a piece: "台账已提交了" has "台账" of one title and "提交" of the
  // other, and names neither. It is kept for the latest given only.
  await heard('台账已提交了');
  assert.deepEqual(kept(), [1, 2]);
  // A file is kept for the piece its name speaks of, and for the latest one where its name speaks of none.
  await heard('', { attachments: [{ kind: 'file', name: '整改报告.docx', size: 2048 }] });
  assert.deepEqual(kept(), [2, 2]);
  await heard('', { attachments: [{ kind: 'file', name: '附件.zip', size: 2048 }] });
  assert.deepEqual(kept(), [2, 3]);
  // A word that names both speaks of both.
  await heard('整改报告和核对台账都交了');
  assert.deepEqual(kept(), [3, 4]);
});

test('a piece whose title is two characters long is spoken of by those two alone, and not by a longer piece’s words', async () => {
  const read = (items) =>
    items.map((item) =>
      item.said.includes('更新台账') ? { id: item.id, needs: true, title: '台账', confidence: 0.9, assignee: '张三', basis: '台账' } : { id: item.id, needs: true, title: '提交整改报告', confidence: 0.9, assignee: '张三', basis: '请于明天17:00前提交整改报告' },
    );
  const one = setup({ answer: read });
  one.sayOwn(one.group, '@张三 请于周五前更新台账');
  one.move(MINUTE);
  one.sayOwn(one.group, GIVEN);
  await one.engine.run();
  // The surer read is filed first, so the numbers do not follow the order in which the work was given.
  const ledger = one.todos().find((piece) => piece.title === '台账');
  const report = one.todos().find((piece) => piece.title === '提交整改报告');
  assert.deepEqual([ledger !== undefined, report !== undefined], [true, true]);
  confirmTodo(one.db, ledger.id, { now: NOW });
  confirmTodo(one.db, report.id, { now: NOW });
  one.say(one.group, '台账今天交了', { from: one.zhang, at: NOW + MINUTE });
  one.move(MINUTE);
  await one.engine.run();
  assert.deepEqual([one.evidence(ledger.id).length, one.evidence(report.id).length], [1, 0], 'the whole of a short title is the run that is looked for');
});

test('a word that it is done is kept for a piece still waiting for the owner’s yes too: he is told of it before he has said it', async () => {
  const { engine, events, evidence, say, sayOwn, todos, move, group, zhang } = setup({ answer: TO_ZHANG });
  sayOwn(group, GIVEN);
  await engine.run();
  const [given] = todos();
  assert.equal(given.status, 'pending');
  say(group, SAID_DONE, { from: zhang, at: NOW + MINUTE });
  move(MINUTE);
  await engine.run();
  assert.deepEqual([todos()[0].status, evidence(given.id).map((one) => one.reason)], ['pending', ['对方说已完成']]);
  assert.deepEqual(events.filter((one) => one.event === 'todo.evidence').map((one) => one.data), [{ id: given.id, title: '提交整改报告', assignee: '张三', reason: '对方说已完成' }]);
});

test('a word that came before the work was given is not evidence, not even when it is read again afterwards', async () => {
  const { db, evidence, say, sayOwn, todos, engine, group, zhang, move } = setup({ answer: TO_ZHANG });
  say(group, SAID_DONE, { from: zhang, at: NOW - 3 * MINUTE });
  sayOwn(group, GIVEN, { at: NOW - 2 * MINUTE });
  await engine.run();
  const [given] = todos();
  assert.deepEqual([evidence(given.id), given.evidenceAt], [[], null]);
  // The whole channel is read again (as when a conversation is taken back into scope): the word is older than the work.
  confirmTodo(db, given.id, { now: NOW });
  db.prepare('DELETE FROM todo_state WHERE channel = ?').run('wecom');
  move(MINUTE);
  await engine.run();
  assert.deepEqual([evidence(given.id), todos()[0].evidenceAt], [[], null]);
});

test('what the owner says of a piece given out blacklists his own words for his own messages only: the same words from somebody else still make his to-do', async () => {
  // Found in review on 2026-12-19: one list for both directions silenced the same words in the other.
  const read = (items) =>
    items.map((item) =>
      item.fromMe ? { id: item.id, needs: true, title: '提交整改报告', confidence: 0.9, assignee: '张三', basis: '请于明天17:00前提交整改报告' } : { id: item.id, needs: true, kind: '上报', title: '交整改报告', confidence: 0.95, basis: '' },
    );
  const one = setup({ answer: read });
  one.sayOwn(one.group, GIVEN);
  await one.engine.run();
  const [piece] = one.todos();
  ignoreTodo(one.db, piece.id, 'not_mine', { now: NOW });
  assert.deepEqual(one.db.prepare('SELECT fingerprint FROM todo_blacklist').all().map((row) => row.fingerprint), [`own:${fingerprintOf('请于明天17:00前提交整改报告')}`], 'kept apart under a mark of its own');
  one.move(MINUTE);
  one.sayOwn(one.group, GIVEN);
  const fromSomebody = one.say(one.single, '请于明天17:00前提交整改报告');
  await one.engine.run();
  const made = one.todos().filter((todo) => todo.id !== piece.id);
  const sources = (id) => one.db.prepare('SELECT message_id AS id FROM todo_sources WHERE todo_id = ?').all(id).map((row) => Number(row.id));
  assert.deepEqual([made.length, made[0].assignee, sources(made[0].id)], [1, '', [fromSomebody]], "the owner's own words are not asked again, and the same words sent to him are a to-do of his own");
});

test('what the owner says of a to-do of his own blacklists those words for other people’s messages only: his own dispatch with the same words is still asked', async () => {
  const read = (items) =>
    items.map((item) =>
      item.fromMe ? { id: item.id, needs: true, title: '提交整改报告', confidence: 0.9, assignee: '张三', basis: '请于明天17:00前提交整改报告' } : { id: item.id, needs: true, kind: '上报', title: '交整改报告', confidence: 0.95, basis: '' },
    );
  const one = setup({ answer: read });
  one.say(one.single, '请于明天17:00前提交整改报告');
  await one.engine.run();
  const [own] = one.todos();
  ignoreTodo(one.db, own.id, 'not_mine', { now: NOW });
  assert.deepEqual(one.db.prepare('SELECT fingerprint FROM todo_blacklist').all().map((row) => row.fingerprint), [fingerprintOf('请于明天17:00前提交整改报告')]);
  one.move(MINUTE);
  one.sayOwn(one.group, GIVEN);
  await one.engine.run();
  assert.deepEqual(one.todos().map((todo) => [todo.assignee, todo.status]), [['', 'cancelled'], ['张三', 'pending']], 'the same words, as the owner gives them out, are work given out');
});

test('an answer, a promise, a refusal or a part of the work is not a word that the work is done', async () => {
  const { engine, evidence, say, todos, move, group, zhang, given } = await givenAndConfirmed();
  // Said by 张三 of the same piece, and none of it says it is done.
  for (const [index, words] of ['收到，周五前完成', '好的，明天完成', '我尽量周内搞定', '完成不了，得下周', '预计下周完成', '@李四 你那边周五前完成', '争取明天搞定了交', '初稿提交了，正式版完成不了'].entries()) {
    say(group, words, { from: zhang, at: NOW + (index + 1) * 1000 });
  }
  move(MINUTE);
  await engine.run();
  assert.deepEqual([evidence(given.id), todos()[0].evidenceAt], [[], null]);
  // What is done is done, whatever else is said of it.
  const word = say(group, '整改报告搞完了，明天再核对一遍数字', { from: zhang, at: NOW + 2 * MINUTE });
  move(MINUTE);
  await engine.run();
  assert.deepEqual(evidence(given.id).map((kept) => Number(kept.messageId)), [word]);
});

test('an answer that reached the database before the piece was made is kept too: the owner is not left without the word', async () => {
  const one = setup({ answer: TO_ZHANG });
  one.sayOwn(one.group, GIVEN);
  const word = one.say(one.group, SAID_DONE, { from: one.zhang, at: NOW - 30000 });
  await one.engine.run();
  const [piece] = one.todos();
  assert.deepEqual([piece.status, piece.evidenceAt, one.evidence(piece.id).map((kept) => Number(kept.messageId))], ['pending', NOW, [word]]);
  assert.deepEqual(one.events.filter((event) => event.event === 'todo.evidence').map((event) => event.data), [{ id: piece.id, title: '提交整改报告', assignee: '张三', reason: '对方说已完成' }]);
});

test('the same words asked again in another conversation are watched there too, from that ask on', async () => {
  const one = setup({ answer: TO_ZHANG });
  one.sayOwn(one.group, GIVEN);
  await one.engine.run();
  const [piece] = one.todos();
  confirmTodo(one.db, piece.id, { now: NOW });
  one.move(MINUTE);
  // Asked again elsewhere, and answered there at once, both before the round: the answer is kept for the piece the ask was joined to.
  one.sayOwn(one.elsewhere, GIVEN);
  const quick = one.say(one.elsewhere, SAID_DONE, { from: one.zhang, at: NOW + 30000 });
  await one.engine.run();
  assert.equal(one.todos().length, 1, 'the second ask is the same piece, said twice');
  assert.deepEqual(one.evidence(piece.id).map((kept) => Number(kept.messageId)), [quick]);
  one.move(MINUTE);
  const word = one.say(one.elsewhere, SAID_DONE, { from: one.zhang, at: NOW + 2 * MINUTE });
  one.move(MINUTE);
  await one.engine.run();
  assert.deepEqual(one.evidence(piece.id).map((kept) => Number(kept.messageId)), [quick, word]);
  // The word that came before the second ask is not kept for it.
  assert.equal(one.evidence(piece.id).length, 2);
});

test('an answer whose words arrive after the message was scored is watched when it is read again', async () => {
  const one = setup({ answer: TO_ZHANG });
  one.sayOwn(one.group, GIVEN);
  const late = one.say(one.group, '', { from: one.zhang, at: NOW - 30000 });
  await one.engine.run();
  const [piece] = one.todos();
  assert.equal(piece.evidenceAt, null, 'an empty message says nothing');
  one.db.prepare('UPDATE messages SET text = ?, synced_at = ? WHERE id = ?').run(SAID_DONE, NOW + 1000, late);
  one.move(MINUTE);
  await one.engine.run();
  assert.deepEqual(one.evidence(piece.id).map((kept) => kept.reason), ['对方说已完成']);
  assert.deepEqual(one.events.filter((event) => event.event === 'todo.evidence').map((event) => event.data), [{ id: piece.id, title: '提交整改报告', assignee: '张三', reason: '对方说已完成' }], 'and the shell is told of it, as of any other word');
});

test('a message that names the owner is never set aside as somebody else’s, whatever the model says: it waits for him', async () => {
  const read = (items) => items.map((item) => ({ id: item.id, needs: true, ownerIsMe: false, title: '汇总月度报表', confidence: 0.9, assignee: '钱编造', basis: '' }));
  const { engine, say, group, candidates, todos } = setup({ answer: read });
  say(group, '@林远 这事你转给钱编造，月度报表由他来汇总', { atMe: true });
  await engine.run();
  assert.deepEqual(todos().map((todo) => [todo.status, todo.assignee]), [['pending', '']]);
  assert.equal(candidates()[0].others, 0, 'in no record of tasks set aside');
});

test('a piece given to somebody cannot be merged into a to-do of the owner’s own, nor into a piece given to somebody else; pieces of one person’s work can', async () => {
  const read = (items) =>
    items.map((item) => (item.fromMe ? { id: item.id, needs: true, title: item.said.includes('李四') ? '提交演练清单' : '提交整改报告', confidence: 0.9, assignee: item.said.includes('李四') ? '李四' : '张三' } : { id: item.id, needs: false }));
  const { db, engine, sayOwn, group, todos } = setup({ answer: read });
  sayOwn(group, GIVEN);
  sayOwn(group, '@李四 请于后天17:00前提交演练清单');
  await engine.run();
  const own = createTodo(db, { title: '写一件自己的事', status: 'active', now: NOW });
  const toZhang = todos().find((todo) => todo.assignee === '张三');
  const toLi = todos().find((todo) => todo.assignee === '李四');
  assert.throws(() => mergeTodo(db, toZhang.id, own, { now: NOW }), /given to the same person/u);
  assert.throws(() => mergeTodo(db, toZhang.id, toLi.id, { now: NOW }), /given to the same person/u);
  assert.throws(() => mergeTodo(db, own, toZhang.id, { now: NOW }), /given to the same person/u);
  assert.equal(db.prepare('SELECT status FROM todos WHERE id = ?').get(toZhang.id).status, 'pending', 'nothing moved');
  const another = createTodo(db, { title: '交给张三的另一件事', status: 'active', assignee: '张三', now: NOW });
  mergeTodo(db, another, toZhang.id, { now: NOW });
  assert.deepEqual([db.prepare('SELECT status FROM todos WHERE id = ?').get(another).status, db.prepare('SELECT assignee FROM todos WHERE id = ?').get(toZhang.id).assignee], ['merged', '张三']);
});

test('the owner’s own words queued before he dismissed them as a to-do of his own are still asked', async () => {
  const read = (items) =>
    items.map((item) =>
      item.fromMe ? { id: item.id, needs: true, title: '提交整改报告', confidence: 0.9, assignee: '张三', basis: '请于明天17:00前提交整改报告' } : { id: item.id, needs: true, kind: '上报', title: '交整改报告', confidence: 0.95, basis: '' },
    );
  const one = setup({ answer: read });
  one.say(one.single, '请于明天17:00前提交整改报告');
  await one.engine.run();
  const [own] = one.todos();
  one.move(MINUTE);
  one.sayOwn(one.group, GIVEN);
  await one.engine.score();
  ignoreTodo(one.db, own.id, 'not_mine', { now: NOW + MINUTE });
  await one.engine.run();
  assert.deepEqual(one.todos().map((todo) => [todo.assignee, todo.status]), [['', 'cancelled'], ['张三', 'pending']], 'the words queued as his own are not decided by what he said of the words sent to him');
});

test('undoing the dismissal of one of two pieces given out with the same words keeps the owner’s words off; undoing both lets them through', async () => {
  // Found in review on 2026-12-19: nothing held the undo of a dismissal of work given out.
  const read = (items) =>
    items.map((item) =>
      item.fromMe ? { id: item.id, needs: true, title: '提交整改报告', confidence: 0.9, assignee: item.said.includes('李四') ? '李四' : '张三' } : { id: item.id, needs: false },
    );
  const one = setup({ answer: read });
  one.sayOwn(one.group, GIVEN);
  one.sayOwn(one.elsewhere, '@李四 请于明天17:00前提交整改报告');
  await one.engine.run();
  const [toZhang, toLi] = one.todos();
  const listed = () => one.db.prepare('SELECT fingerprint FROM todo_blacklist').all().map((row) => row.fingerprint);
  const key = `own:${fingerprintOf('请于明天17:00前提交整改报告')}`;
  ignoreTodo(one.db, toZhang.id, 'not_mine', { now: NOW + MINUTE });
  ignoreTodo(one.db, toLi.id, 'notice', { now: NOW + MINUTE });
  assert.deepEqual(listed(), [key]);
  undoTodo(one.db, toZhang.id, { now: NOW + 2 * MINUTE });
  assert.deepEqual(listed(), [key], 'the other dismissal still bars the words');
  undoTodo(one.db, toLi.id, { now: NOW + 2 * MINUTE });
  assert.deepEqual(listed(), [], 'with both undone the words are let through');
});

test('a piece given out that the owner said was no to-do, and then reopened, is work given out again, and his own words are let through', async () => {
  // The way there in the page (2026-12-19, the tests reviewer’s skeptic): there is no plain cancelling of a to-do in
  // the page, but 「不是」 followed by 「重开」, which is a yes the second time round.
  const one = setup({ answer: (items) => items.map((item) => ({ id: item.id, needs: true, title: '提交整改报告', confidence: 0.9, assignee: '张三' })) });
  one.sayOwn(one.group, GIVEN);
  await one.engine.run();
  const [piece] = one.todos();
  const listed = () => one.db.prepare('SELECT fingerprint FROM todo_blacklist').all().map((row) => row.fingerprint);
  const key = `own:${fingerprintOf('请于明天17:00前提交整改报告')}`;
  ignoreTodo(one.db, piece.id, 'not_mine', { now: NOW + MINUTE });
  assert.deepEqual([one.todos()[0].status, listed()], ['cancelled', [key]]);
  reopenTodo(one.db, piece.id, { now: NOW + 2 * MINUTE });
  const read = one.db.prepare(`SELECT status, ${SAID_YES} AS saidYes FROM todos WHERE id = ?`).get(piece.id);
  assert.deepEqual([read.status, read.saidYes, listed()], ['active', 1, []], 'running again, read as what the owner said yes to, and his own words off the blacklist');
});
