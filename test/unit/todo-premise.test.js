import test from 'node:test';
import assert from 'node:assert/strict';
import { createTodoEngine } from '../../src/todo/engine.js';
import { recipientOf } from '../../src/todo/who.js';
import { migrated } from '../helpers.js';
import { makeSeeder } from '../helpers/seed.js';

/**
 * What the model is told before it judges (2026-12-19): who the recipient is, and of each message which chat it is
 * in, whether it names the recipient, who sent it and whether the recipient sent it. And what becomes of a task the
 * model says is somebody else's. The clock stands at Friday, 2026-12-19, ten in the morning.
 */

const NOW = new Date(2026, 11, 19, 10, 0).getTime();
const ASK = '请于本周五17:00前提交报表';

function setup(options = {}) {
  const db = migrated();
  const seed = makeSeeder(db);
  const me = options.noSelf ? null : seed.person('林远', { self: true, dept: options.dept ?? '编造的部门' });
  const colleague = seed.person('Colleague');
  const group = seed.conversation({ title: 'Work', type: 'group' });
  const single = seed.conversation({ title: 'Direct', type: 'single', peer: colleague });
  const calls = [];
  let clock = NOW;
  const good = (items) => items.map((item) => ({ id: item.id, needs: true, kind: '上报', title: item.said.slice(0, 8), confidence: 0.95, dueText: '', reason: 'r', basis: '' }));
  // A model that can always be asked, as the chain says it can.
  const llm = {
    ready: () => true,
    ask: async ({ system, user }) => {
      const items = JSON.parse(user).items;
      calls.push({ system, items });
      const out = await (options.answer ?? (() => undefined))(items, calls.length);
      return { text: typeof out === 'string' ? out : JSON.stringify({ items: out ?? good(items) }), inputTokens: 100, outputTokens: 50, tookMs: 5, model: 'glm-5.4' };
    },
  };
  const config = { ai: { baseUrl: 'https://model.invalid', model: 'glm-5.4', apiKey: 'k', timeoutMs: 1000, maxTokens: 2048, dailyCallCap: 30, dailyTokenCap: 200000, batchTokens: 6000, batchItems: 10, intervalMinutes: 10 } };
  const engine = createTodoEngine({ db, config, llm, now: () => clock, publish: () => {}, logger: { info() {}, warn() {}, error() {} } });
  const say = (conv, text, extra = {}) => seed.message(conv, { text, from: colleague, at: clock - 60000, ...extra });
  const candidates = () =>
    db
      .prepare('SELECT message_id AS id, attempts, errors, decided_at AS decidedAt, todo_id AS todoId, model_json AS modelJson, assignee, others FROM candidate_log ORDER BY message_id')
      .all()
      .map((row) => ({ ...row }));
  const todos = () => db.prepare('SELECT id, title, status, tier, owner_is_me AS ownerIsMe, assignee FROM todos ORDER BY id').all().map((row) => ({ ...row }));
  return { db, engine, calls, say, candidates, todos, me, colleague, group, single, set: (key, value) => db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value) };
}

test('the recipient is the one marked as the owner, whoever else is on record before them, and nothing is invented where nothing is recorded', () => {
  const db = migrated();
  const seed = makeSeeder(db);
  seed.person('Colleague', { dept: '别的部门' });
  // The owner's first account on record carries no name yet; a second carries the name, and the department is on neither's
  // own: the first name and the first department on record for the owner are each taken for themselves.
  seed.person('', { self: true });
  db.prepare("INSERT INTO people (channel, ext_id, name, dept, is_self) VALUES ('qmx', 'made-up:owner:2', '林远', '', 1)").run();
  db.prepare("INSERT INTO people (channel, ext_id, name, dept, is_self) VALUES ('mail', 'made-up:owner:3', '', '编造的部门', 1)").run();
  assert.deepEqual(recipientOf(db), { name: '林远', dept: '编造的部门' });
  db.prepare("UPDATE people SET dept = '' WHERE channel = 'mail'").run();
  assert.deepEqual(recipientOf(db), { name: '林远', dept: '' }, 'a department is not invented');
  db.prepare("UPDATE people SET name = '' WHERE channel = 'qmx'").run();
  assert.deepEqual(recipientOf(db), { name: '', dept: '' }, 'nor a name');
});

test('the model is told who the recipient is, by name and department, and of each message which chat it is in, whether it names the recipient and who sent it', async () => {
  const { engine, calls, say, single, group, todos } = setup();
  const direct = say(single, ASK);
  const named = say(group, ASK, { atMe: true });
  await engine.run();
  assert.equal(calls.length, 1);
  assert.ok(calls[0].system.includes('收件人：林远（编造的部门）。'), 'the name and the department the workbench knows');
  assert.ok(calls[0].system.includes('收件人的岗位说明：未填写'), 'and that no job description was given');
  assert.deepEqual(
    calls[0].items.map((item) => [item.id, item.where, item.sender, item.chat, item.atMe, item.fromMe]),
    [
      [direct, 'Direct', 'Colleague', '单聊', false, false],
      [named, 'Work', 'Colleague', '群聊', true, false],
    ],
  );
  assert.deepEqual(todos().map((todo) => [todo.ownerIsMe, todo.assignee]), [[1, '']], 'a task for the recipient is a to-do as before');
});

test('with no recorded name of the recipient the prompt says so, and a department is named only where one is recorded', async () => {
  const none = setup({ noSelf: true });
  none.say(none.single, ASK);
  await none.engine.run();
  assert.ok(none.calls[0].system.includes('收件人：未记录。'));
  assert.equal(none.calls[0].system.includes('收件人：林远'), false);
  const bare = setup({ dept: '' });
  bare.say(bare.single, ASK);
  await bare.engine.run();
  assert.ok(bare.calls[0].system.includes('收件人：林远。'));
});

test("a task the model judges to be somebody else's makes no to-do, and a record is kept of whom it was given to", async () => {
  // The first is read as somebody else's task; the second is the recipient's own, as before.
  const others = (items) =>
    items.map((item, index) => ({ id: item.id, needs: true, kind: '上报', title: item.said.slice(0, 8), confidence: 0.95, ownerIsMe: index !== 0, assignee: index === 0 ? '张三' : '', reason: index === 0 ? '交给张三' : 'r', basis: '' }));
  const { engine, say, single, candidates, todos } = setup({ answer: others });
  const first = say(single, '张三请于明天17:00前提交整改报告');
  const second = say(single, ASK);
  await engine.run();
  // The second is the recipient's own task and makes a to-do as before; the first makes none.
  assert.deepEqual(todos().map((todo) => [todo.title, todo.ownerIsMe, todo.assignee]), [['请于本周五17:', 1, '']], "nothing enters 待确认 for a task that is somebody else's");
  assert.deepEqual(
    candidates().map((row) => [row.id === first, row.attempts, row.errors, row.decidedAt !== null, row.todoId, row.assignee, JSON.parse(row.modelJson).ownerIsMe, row.others]),
    [[true, 1, 0, true, null, '张三', false, 1], [false, 1, 0, true, 1, '', true, 0]],
    'the first is decided with no to-do, marked as somebody else\'s task and with whom it was given to; the second is the recipient\'s own and has its to-do',
  );
});

test("a task the model calls somebody else's while naming nobody is left to the recipient as before: it waits in 待确认, and is in no record", async () => {
  // Measured on 2026-12-19: told to set a task aside when it was somebody else's, the model set aside every request
  // that named nobody. Only a named somebody else's task is clearly not the recipient's; any other is his to say.
  const read = (items) => items.map((item) => ({ id: item.id, needs: true, title: '各班组报送材料', confidence: 0.95, ownerIsMe: false, assignee: '', reason: '像是各组的事', basis: '' }));
  const { engine, say, single, candidates, todos } = setup({ answer: read });
  say(single, '各班组请于明天17:00前报送材料');
  await engine.run();
  assert.deepEqual(todos().map((todo) => [todo.title, todo.status, todo.assignee]), [['各班组报送材料', 'pending', '']], 'it waits for the recipient as any to-do does');
  assert.deepEqual(candidates().map((row) => [row.decidedAt !== null, row.todoId, row.others, row.assignee]), [[true, todos()[0].id, 0, '']]);
});
