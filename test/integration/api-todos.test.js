import test from 'node:test';
import assert from 'node:assert/strict';
import { boot, client, PASSPHRASE, setTestPassphrase } from '../helpers/app.js';
import { makeSeeder } from '../helpers/seed.js';
import { cancelTodo, createTodo, doneTodo } from '../../src/todo/store.js';
import { createTodoEngine } from '../../src/todo/engine.js';
import { migrated } from '../helpers.js';
import { createEventHub } from '../../src/server/events.js';

/** The addresses of to-dos, and the settings and usage of the finding of them. Every call is inside this process. */

const BASE = new Date(2026, 11, 9, 10, 0).getTime();

async function signedIn(t, { engine, reminders, hub, db: given, now } = {}) {
  let clock = BASE;
  const db = given ?? migrated();
  const seed = makeSeeder(db);
  seed.person('Me', { self: true });
  const bob = seed.person('Bob');
  const chat = seed.conversation({ title: 'Bob', type: 'single', peer: bob });
  // Kept for a test that writes a message after the workbench has already been asked.
  const messageId = seed.message(chat, { text: '请于本周五17:00前提交报表', from: bob, at: BASE - 60000 });
  const todoId = createTodo(db, { title: '提交报表', fromMessageId: messageId, sources: [{ messageId, role: 'origin' }], now: BASE - 30000 });
  const oldChat = seed.conversation({ title: 'Old' });
  seed.message(oldChat, { text: '很久以前的消息', from: bob, at: BASE - 40 * 86400000 });
  const { app } = await boot(t, { db, now: now ?? (() => clock), engine, reminders, hub });
  t.after(() => db.close());
  setTestPassphrase(db);
  const c = client(app);
  const login = await c.post('/api/auth/login', { passphrase: PASSPHRASE, device: 'a test' });
  assert.equal(login.statusCode, 200);
  return { c, app, db, chat, oldChat, messageId, todoId, seed, bob };
}

test('the addresses of to-dos are for a session only, and what changes something asks for the token', async (t) => {
  const { c, app, todoId } = await signedIn(t);
  const list = await c.get('/api/todos');
  assert.equal(list.statusCode, 200);
  assert.equal(list.json().items.length, 1);
  const one = await c.get(`/api/todos/${todoId}`);
  assert.equal(one.statusCode, 200);
  assert.equal(one.json().title, '提交报表');
  assert.equal(one.json().sources.length, 1);
  const overview = await c.get('/api/todos/overview');
  assert.equal(overview.statusCode, 200);
  assert.equal(overview.json().counts.pending, 1);
  assert.equal((await c.get('/api/todos/99999')).statusCode, 404);
  // A change without the token of the session is refused, though the session is there.
  const bare = await c.send('POST', `/api/todos/${todoId}/confirm`, '{}', { 'content-type': 'application/json', 'x-gzt': '1' });
  assert.equal(bare.statusCode, 403);
  // And a caller with no session gets no list at all.
  const anonymous = await client(app).get('/api/todos');
  assert.equal(anonymous.statusCode, 401);
});

test('a to-do is confirmed, done, undone, snoozed and dismissed with a reason', async (t) => {
  const { c, todoId } = await signedIn(t);
  assert.equal((await c.post(`/api/todos/${todoId}/confirm`)).json().status, 'active');
  assert.equal((await c.post(`/api/todos/${todoId}/confirm`)).statusCode, 409);
  const done = await c.post(`/api/todos/${todoId}/done`);
  assert.deepEqual([done.json().status, done.json().doneAt !== null], ['done', true]);
  assert.equal((await c.post(`/api/todos/${todoId}/done`)).statusCode, 409);
  assert.equal((await c.post(`/api/todos/${todoId}/undo`)).json().status, 'active', 'undoing a finish takes it back');
  const snoozed = await c.post(`/api/todos/${todoId}/snooze`, { until: '1h' });
  assert.equal(snoozed.json().status, 'snoozed');
  assert.ok(snoozed.json().snoozeUntil > 0);
  assert.equal((await c.post(`/api/todos/${todoId}/snooze`, { until: 'whenever' })).statusCode, 400);
  const dismissed = await c.post(`/api/todos/${todoId}/ignore`, { reason: 'notice' });
  assert.deepEqual([dismissed.json().status, dismissed.json().dismissedReason], ['cancelled', 'notice']);
  assert.equal((await c.post(`/api/todos/${todoId}/ignore`, { reason: 'not a reason' })).statusCode, 400);
  assert.equal((await c.post(`/api/todos/${todoId}/done`)).statusCode, 409);
  assert.equal((await c.post(`/api/todos/${todoId}/reopen`)).json().status, 'active');
  const patched = await c.patch(`/api/todos/${todoId}`, { title: '提交安全生产报表', dueAt: BASE + 86400000 });
  assert.deepEqual([patched.json().title, patched.json().dueAt], ['提交安全生产报表', BASE + 86400000]);
  assert.equal((await c.post('/api/todos/99999/confirm')).statusCode, 404);
  const cancelled = await c.post(`/api/todos/${todoId}/cancel`, { reason: '不归我' });
  assert.equal(cancelled.json().status, 'cancelled');
});

test('a to-do is made by hand from a message, and from words alone', async (t) => {
  const { c, db, messageId } = await signedIn(t);
  const words = await c.post('/api/todos', { title: '写一件自己的事' });
  assert.equal(words.statusCode, 200);
  assert.deepEqual([words.json().status, words.json().tier, words.json().sources.length], ['active', 'manual', 0]);
  const fromMessage = await c.post('/api/todos', { title: '由消息新建', messageId, dueAt: BASE + 86400000 });
  assert.equal(fromMessage.statusCode, 200);
  assert.equal(fromMessage.json().sources.length, 1);
  assert.equal(fromMessage.json().sources[0].role, 'manual');
  assert.ok(fromMessage.json().fingerprint !== '');
  assert.equal((await c.post('/api/todos', { title: '', messageId })).statusCode, 400);
  assert.equal((await c.post('/api/todos', { title: 'x', messageId: 99999 })).statusCode, 404);
  // Merging one into another moves the source, and the merged one says where it went.
  const merged = await c.post(`/api/todos/${fromMessage.json().id}/merge`, { into: words.json().id });
  assert.equal(merged.statusCode, 200);
  assert.equal(merged.json().sources.length, 1);
  assert.equal(db.prepare('SELECT status, merged_into AS mergedInto FROM todos WHERE id = ?').get(fromMessage.json().id).status, 'merged');
  assert.equal(db.prepare("SELECT count(*) AS n FROM audit_log WHERE action = 'todo.made'").get().n, 2, 'making one by hand is audited');
});

test('the settings of recognition are read and changed, and each change is audited', async (t) => {
  const { c, db, chat, oldChat } = await signedIn(t);
  const before = await c.get('/api/system/todo');
  assert.equal(before.statusCode, 200);
  assert.deepEqual([before.json().role, before.json().autoConfirm, before.json().aiOn, before.json().excluded], ['', false, true, []]);
  assert.ok(before.json().conversations.some((row) => row.id === chat && row.messages === 1));
  assert.ok(!before.json().conversations.some((row) => row.id === oldChat), 'only the last thirty days count');
  const changed = await c.patch('/api/system/todo', { role: '负责安全生产报表汇总', aiOn: false, autoConfirm: true });
  assert.deepEqual(changed.json().changed, ['role', 'autoConfirm', 'aiOn']);
  const excluded = await c.patch('/api/system/todo', { excluded: [chat] });
  assert.deepEqual(excluded.json().changed, ['excluded']);
  const after = await c.get('/api/system/todo');
  assert.deepEqual([after.json().role, after.json().aiOn, after.json().autoConfirm, after.json().excluded], ['负责安全生产报表汇总', false, true, [chat]]);
  const audits = db.prepare("SELECT target FROM audit_log WHERE action = 'todo.settings' ORDER BY id").all().map((row) => row.target);
  assert.deepEqual(audits, ['role', 'autoConfirm', 'aiOn', 'excluded']);
  assert.ok(!db.prepare("SELECT group_concat(detail) AS words FROM audit_log WHERE action = 'todo.settings'").get().words.includes('报表'), 'the job description itself is not in the audit');
  assert.equal((await c.patch('/api/system/todo', {})).statusCode, 400);
  // The scope can also be changed as a delta: what one tab adds is not lost when another saves its own change.
  await c.patch('/api/system/todo', { exclude: [chat] });
  await c.patch('/api/system/todo', { exclude: [oldChat] });
  assert.deepEqual((await c.get('/api/system/todo')).json().excluded.sort(), [chat, oldChat].sort(), 'a second change does not erase the first');
  await c.patch('/api/system/todo', { include: [chat] });
  assert.deepEqual((await c.get('/api/system/todo')).json().excluded, [oldChat], 'and taking one back leaves the other');
});

test('a run can be asked for now', async (t) => {
  const engine = {
    state: () => ({ running: false }),
    run: async () => ({ scored: 2, sent: 1, made: 1 }),
  };
  const { c } = await signedIn(t, { engine });
  const run = await c.post('/api/system/todo-run');
  assert.equal(run.statusCode, 200);
  assert.deepEqual(run.json(), { scored: 2, sent: 1, made: 1 });
  const usage = await c.get('/api/system/usage');
  assert.equal(usage.statusCode, 200);
  assert.equal(usage.json().state, 'no key');
  assert.deepEqual(usage.json().today, { calls: 0, tokens: 0, items: 0 });
  // One going on already is not begun again.
  const busy = await signedIn(t, { engine: { state: () => ({ running: true }), run: engine.run } });
  assert.equal((await busy.c.post('/api/system/todo-run')).statusCode, 409);
  const none = await signedIn(t);
  assert.equal((await none.c.post('/api/system/todo-run')).statusCode, 503);
});

test('the usage address evaluates the workbench clock for today\'s totals', async (t) => {
  const { c, db } = await signedIn(t);
  db.prepare('INSERT INTO ai_jobs (kind, status, model, input_hash, items, input_tokens, output_tokens, took_ms, error, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run('extract', 'ok', 'glm-5.4', 'today', 3, 100, 50, 10, '', BASE - 1000);
  const usage = await c.get('/api/system/usage');
  assert.equal(usage.statusCode, 200);
  assert.deepEqual(usage.json().today, { calls: 1, tokens: 150, items: 3 });
  assert.equal(usage.json().lastCallAt, BASE - 1000);
});

test('work given out can be entered by hand: it is running at once, names whom it was given to, and is counted apart', async (t) => {
  const { c, db } = await signedIn(t);
  const made = await c.post('/api/todos', { title: '让张三核对台账', assignee: '张三', dueAt: BASE + 2 * 86400000 });
  assert.equal(made.statusCode, 200);
  assert.deepEqual([made.json().status, made.json().tier, made.json().assignee, made.json().evidenceAt], ['active', 'manual', '张三', null]);
  assert.equal(db.prepare('SELECT assignee FROM todos WHERE id = ?').get(made.json().id).assignee, '张三');
  // The whole open list carries it; the owner's own lists and counts do not.
  const open = await c.get('/api/todos');
  assert.deepEqual(open.json().items.map((one) => one.assignee), ['', '张三']);
  const view = (await c.get('/api/todos/overview')).json().counts;
  assert.deepEqual([view.pending, view.active, view.delegated], [1, 0, 1]);
  // A name that is nothing is not a name.
  assert.equal((await c.post('/api/todos', { title: 'x', assignee: '' })).statusCode, 400);
  // The owner closes it with the same act as any to-do; it is then no longer work given out.
  assert.equal((await c.post(`/api/todos/${made.json().id}/done`, {})).json().status, 'done');
  assert.equal((await c.get('/api/todos/overview')).json().counts.delegated, 0);
  // Nothing is due where nothing was said of one: the page sends no due time at all, for a null one is refused.
  const noDue = await c.post('/api/todos', { title: '让孙七巡检机房', assignee: '孙七' });
  assert.deepEqual([noDue.statusCode, noDue.json().status, noDue.json().dueAt, noDue.json().assignee], [200, 'active', null, '孙七']);
  assert.equal((await c.post('/api/todos', { title: 'x', assignee: '孙七', dueAt: null })).statusCode, 400);
});

test('a piece entered by hand names somebody: spaces alone or the mark alone are refused, and the mark before a name is not kept', async (t) => {
  // Found in review on 2026-12-19: a name of spaces passed the length and made an ordinary to-do of the owner's own.
  const { c } = await signedIn(t);
  for (const assignee of ['   ', '　', '@', '＠', ' @ ']) assert.equal((await c.post('/api/todos', { title: 'x', assignee })).statusCode, 400, JSON.stringify(assignee));
  for (const assignee of ['＠张三', '@张三', ' 张三 ']) assert.equal((await c.post('/api/todos', { title: '让张三核对台账', assignee })).json().assignee, '张三');
  // A due time in the past is taken: a piece entered after the fact is often already due.
  const late = await c.post('/api/todos', { title: '让李四补交记录', assignee: '李四', dueAt: BASE - 86400000 });
  assert.deepEqual([late.statusCode, late.json().overdue, late.json().assignee], [200, true, '李四']);
});

test('the system page is told who the recipient is, and what the model judged to be somebody else’s: no to-do, a record', async (t) => {
  const { c, app, db, messageId, todoId } = await signedIn(t);
  assert.deepEqual((await c.get('/api/system/todo')).json().who, { name: 'Me', dept: '' }, 'the name on record for the owner, and that no department is');
  const judged = JSON.stringify({ id: messageId, needs: true, ownerIsMe: false, assignee: '张三', title: '张三提交报表', reason: '交给张三', basis: '' });
  // What the engine writes when the model says a message is somebody else's task.
  db.prepare("INSERT INTO candidate_log (message_id, rule_score, tier, scored_at, sent_at, attempts, decided_at, assignee, others, model_json) VALUES (?, 0.9, 'send', ?, ?, 1, ?, '张三', 1, ?)").run(messageId, BASE - 1000, BASE - 500, BASE, judged);
  const others = await c.get('/api/system/todo-others');
  assert.equal(others.statusCode, 200);
  // The record is for a session only.
  assert.equal((await client(app).get('/api/system/todo-others')).statusCode, 401);
  assert.deepEqual(
    others.json().items.map((one) => [one.messageId, one.at, one.assignee, one.title, one.reason, one.conversationId !== null, one.conversationTitle, one.senderName, one.text.startsWith('请于本周五17:00前提交报表')]),
    [[messageId, BASE, '张三', '张三提交报表', '交给张三', true, 'Bob', 'Bob', true]],
  );
  // What became a to-do is not in it, whoever it was given to.
  db.prepare("UPDATE candidate_log SET todo_id = ? WHERE message_id = ?").run(todoId, messageId);
  assert.deepEqual((await c.get('/api/system/todo-others')).json().items, [], 'what became a to-do is not in the record, whoever it was given to');
  // What was decided with no to-do for another reason is not in it, though what the model said reads the same: the mark of this judgement decides.
  db.prepare('UPDATE candidate_log SET todo_id = NULL, others = 0 WHERE message_id = ?').run(messageId);
  assert.deepEqual((await c.get('/api/system/todo-others')).json().items, []);
});

test('a cursor that is not one is an invalid request, not a fault', async (t) => {
  const { c } = await signedIn(t);
  const answer = await c.get('/api/todos?cursor=not-a-cursor');
  assert.equal(answer.statusCode, 400);
  assert.deepEqual(answer.json(), { error: 'invalid request' });
  assert.equal((await c.get('/api/todos?cursor=1.1796781600000.7&limit=5')).statusCode, 200, 'a cursor of the list is taken');
});

test('what is finished comes through the address the last closed first, page by page, each one once', async (t) => {
  // 2026-12-21, the owner's decision: the page reads that list thirty at a time, and the one he has just closed is to be on the first.
  const { c, db, todoId } = await signedIn(t);
  doneTodo(db, todoId, { now: BASE - 4 * 86400000 });
  // The last of them was cancelled, not finished: it stands where its closing puts it, not after every finished one.
  const old = [1, 2, 3, 4].map((days) => {
    const id = createTodo(db, { title: `更早关掉的事${days}`, now: BASE - days * 86400000 });
    if (days === 4) cancelTodo(db, id, { now: BASE - days * 86400000 - 60000 });
    else doneTodo(db, id, { now: BASE - days * 86400000 - 60000 });
    return id;
  });
  const first = await c.get('/api/todos?status=closed&limit=2');
  assert.equal(first.statusCode, 200);
  assert.deepEqual([first.json().items.length, first.json().next !== null], [2, true], 'a page of two, with a page after it');
  const seen = [...first.json().items.map((one) => one.id)];
  const sizes = [first.json().items.length];
  let cursor = first.json().next;
  // Bounded, so that a cursor that came round again would end the test and not hang it.
  for (let page = 0; cursor !== null && page < 10; page += 1) {
    const next = await c.get(`/api/todos?status=closed&limit=2&cursor=${encodeURIComponent(cursor)}`);
    assert.equal(next.statusCode, 200);
    sizes.push(next.json().items.length);
    for (const one of next.json().items) seen.push(one.id);
    cursor = next.json().next;
  }
  assert.equal(cursor, null, 'the pages end');
  assert.deepEqual(sizes, [2, 2, 1], 'two pages of two and one of one');
  assert.deepEqual(seen, [old[0], old[1], old[2], todoId, old[3]], 'every one once, the last closed first, the cancelled one where its closing puts it');
});

test('what the owner does with a to-do is told to the stream of events, so every open page follows it', async (t) => {
  const hub = createEventHub({ setTimer: () => 1, clearTimer: () => {} });
  const seen = [];
  const publish = hub.publish;
  hub.publish = (event, data) => {
    seen.push({ event, data });
    publish(event, data);
  };
  let clock = BASE;
  const db = migrated();
  const { c, todoId } = await signedIn(t, { db, hub, now: () => clock });
  await c.post(`/api/todos/${todoId}/confirm`);
  await c.post(`/api/todos/${todoId}/done`);
  await c.post(`/api/todos/${todoId}/reopen`);
  await c.patch(`/api/todos/${todoId}`, { title: '提交安全生产报表' });
  const made = await c.post('/api/todos', { title: '写一件自己的事' });
  clock += 1000;
  assert.equal((await c.post('/api/todos/99999/confirm')).statusCode, 404);
  assert.equal((await c.post(`/api/todos/${todoId}/confirm`)).statusCode, 409, 'and one refused for its state');
  const told = seen.filter((one) => one.event === 'todo.changed' || one.event === 'todo.new');
  assert.deepEqual(
    told.map((one) => [one.event, one.data.id, one.data.status]),
    [
      ['todo.changed', todoId, 'active'],
      ['todo.changed', todoId, 'done'],
      ['todo.changed', todoId, 'active'],
      ['todo.changed', todoId, 'active'],
      ['todo.new', made.json().id, 'active'],
    ],
    'each act of the owner that was taken is one event, with what the to-do is now; a refused one tells nothing',
  );
});
test('a conversation that is included again has its messages scored too', async (t) => {
  const { db, c, chat, seed, bob } = await signedIn(t);
  // A message that came in while the conversation was left out is not read at all then.
  await c.patch('/api/system/todo', { excluded: [chat] });
  const engine = createTodoEngine({
    db,
    config: { ai: { baseUrl: 'https://model.invalid', model: 'glm-5.4', apiKey: '', timeoutMs: 1000, maxTokens: 2048, dailyCallCap: 30, dailyTokenCap: 200000, batchTokens: 6000, batchItems: 10, intervalMinutes: 10 } },
    llm: { ready: () => false, ask: async () => ({ text: '{"items":[]}', inputTokens: 0, outputTokens: 0, tookMs: 1, model: 'glm-5.4' }) },
    now: () => BASE,
    publish: () => {},
    logger: { info() {}, warn() {}, error() {} },
    setTimer: () => 1,
    clearTimer: () => {},
  });
  const late = seed.message(chat, { text: '请于明天17:00前提交报表', from: bob, at: BASE + 1000 });
  await engine.run();
  assert.equal(db.prepare('SELECT message_id FROM candidate_log WHERE message_id = ?').get(late), undefined, 'while it is left out, nothing is written down');
  // The owner takes it back into the scope: what came in while it was out is read then.
  await c.patch('/api/system/todo', { excluded: [] });
  await engine.run();
  assert.ok(db.prepare('SELECT message_id FROM candidate_log WHERE message_id = ?').get(late) !== undefined, 'the message is scored after all');
});

test('including a conversation and rewinding its water mark are one act: a failed rewind changes neither', async (t) => {
  const { db, c, chat, seed, bob } = await signedIn(t);
  await c.patch('/api/system/todo', { excluded: [chat] });
  const late = seed.message(chat, { text: '请于明天17:00前提交报表', from: bob, at: BASE + 1000 });
  const engine = createTodoEngine({
    db,
    config: { ai: { baseUrl: 'https://model.invalid', model: 'glm-5.4', apiKey: '', timeoutMs: 1000, maxTokens: 2048, dailyCallCap: 30, dailyTokenCap: 200000, batchTokens: 6000, batchItems: 10, intervalMinutes: 10 } },
    llm: { ready: () => false, ask: async () => ({ text: '{"items":[]}', inputTokens: 0, outputTokens: 0, tookMs: 1, model: 'glm-5.4' }) },
    now: () => BASE,
    publish: () => {},
    logger: { info() {}, warn() {}, error() {} },
    setTimer: () => 1,
    clearTimer: () => {},
  });
  await engine.score();
  const before = db.prepare("SELECT scored_to AS after FROM todo_state WHERE channel = 'wecom'").get().after;
  const original = db.prepare.bind(db);
  db.prepare = (sql) => {
    if (sql.startsWith('UPDATE todo_state SET scored_to')) throw new Error('a made-up write failure');
    return original(sql);
  };
  let failed;
  try {
    failed = await c.patch('/api/system/todo', { excluded: [] });
  } finally {
    db.prepare = original;
  }
  assert.equal(failed.statusCode, 500);
  assert.deepEqual((await c.get('/api/system/todo')).json().excluded, [chat], 'the setting rolls back with the rewind');
  assert.equal(db.prepare("SELECT scored_to AS after FROM todo_state WHERE channel = 'wecom'").get().after, before);
  assert.equal((await c.patch('/api/system/todo', { excluded: [] })).statusCode, 200, 'the same request can be retried');
  await engine.score();
  assert.ok(db.prepare('SELECT message_id FROM candidate_log WHERE message_id = ?').get(late) !== undefined);
});
