import test from 'node:test';
import assert from 'node:assert/strict';
import { listTodos, todoDetail, todosOverview, todoUsage } from '../../src/server/read/todos.js';
import { RefusedError } from '../../src/server/read/errors.js';
import { cancelTodo, confirmTodo, createTodo, doneTodo, reopenTodo, snoozeTodo, undoTodo } from '../../src/todo/store.js';
import { migrated } from '../helpers.js';
import { makeSeeder } from '../helpers/seed.js';

/** What the pages of to-dos read. The clock is Wednesday, 2026-12-09, ten in the morning. */

const NOW = new Date(2026, 11, 9, 10, 0).getTime();
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

function setup() {
  const db = migrated();
  const seed = makeSeeder(db);
  seed.person('Owner', { self: true });
  const other = seed.person('Colleague');
  const chat = seed.conversation({ title: 'Work', type: 'group' });
  const messageId = seed.message(chat, { text: '请于本周五17:00前提交报表，报表要有十二月的数字。', from: other, at: NOW - 2 * HOUR });
  const make = (fields = {}) => createTodo(db, { title: '提交报表', fromMessageId: messageId, sources: [{ messageId, role: 'origin' }], now: NOW - HOUR, ...fields });
  return { db, seed, chat, other, messageId, make };
}

test('the list is in the order of what is due, overdue first, page by page', () => {
  const { db, make } = setup();
  const later = make({ title: '后天的事', dueAt: NOW + 2 * DAY });
  const overdue = make({ title: '已经逾期的事', dueAt: NOW - HOUR });
  const noDue = make({ title: '没写截止的事' });
  const soon = make({ title: '明天的事', dueAt: NOW + DAY });
  const done = make({ title: '办完的事', status: 'done', doneAt: NOW });
  const snoozed = make({ title: '延后的事', status: 'snoozed' });
  const page = listTodos(db, { limit: 2 }, NOW);
  assert.deepEqual(page.items.map((row) => row.title), ['已经逾期的事', '没写截止的事'], 'overdue first, then by when it is due or was made');
  assert.equal(page.items[0].overdue, true);
  assert.equal(page.items[1].overdue, false);
  assert.ok(page.next !== null);
  const second = listTodos(db, { limit: 2, cursor: page.next }, NOW);
  assert.deepEqual(second.items.map((row) => row.title), ['延后的事', '明天的事']);
  assert.ok(second.next !== null);
  const third = listTodos(db, { limit: 2, cursor: second.next }, NOW);
  assert.deepEqual(third.items.map((row) => row.title), ['后天的事']);
  assert.equal(third.next, null, 'and there is no page after that');
  // Each state on its own, and the postponed ones when asked for.
  assert.deepEqual(listTodos(db, { status: 'done' }, NOW).items.map((row) => row.id), [done]);
  assert.deepEqual(listTodos(db, { status: 'closed' }, NOW).items.map((row) => row.id), [done], 'the closed ones are done, cancelled and expired together');
  assert.deepEqual(listTodos(db, { snoozed: 1 }, NOW).items.map((row) => row.id), [snoozed]);
  assert.equal(listTodos(db, {}, NOW).items.some((row) => row.id === done), false, 'a finished one is not among the open ones');
  assert.throws(() => listTodos(db, { cursor: 'nonsense' }, NOW));
  // A row carries what a page shows of where it came from.
  const row = listTodos(db, { status: 'done' }, NOW).items[0];
  assert.deepEqual([row.channels, row.sourceCount, row.ownerIsMe], [['wecom'], 1, true]);
  assert.deepEqual([row.conversationTitle, row.senderName], ['Work', 'Colleague'], 'and the conversation and the sender of the message it came from');
});

test('the list can be cut to what is due by the end of today, and to what is due in the week after it', () => {
  const { db, make } = setup();
  const dayStart = new Date(2026, 11, 9, 0, 0).getTime();
  const endOfToday = dayStart + DAY;
  make({ title: '上周就到期的事', status: 'active', dueAt: NOW - 2 * DAY });
  make({ title: '今天早上过了点的事', dueAt: NOW - HOUR });
  make({ title: '今天下午五点的事', status: 'active', dueAt: NOW + 7 * HOUR });
  make({ title: '今晚最后一刻的事', status: 'snoozed', dueAt: endOfToday - 1 });
  make({ title: '明天零点的事', status: 'active', dueAt: endOfToday });
  make({ title: '下周四的事', status: 'snoozed', dueAt: NOW + 3 * DAY });
  make({ title: '七天后的事', status: 'active', dueAt: NOW + 7 * DAY - 1 });
  make({ title: '七天开外的事', status: 'active', dueAt: NOW + 7 * DAY });
  make({ title: '没写截止的事', status: 'active' });
  make({ title: '今天到期却办完的事', status: 'done', dueAt: NOW + HOUR, doneAt: NOW });
  const titles = (query, now = NOW) => listTodos(db, query, now).items.map((row) => row.title);
  const byToday = ['上周就到期的事', '今天早上过了点的事', '今天下午五点的事', '今晚最后一刻的事'];
  assert.deepEqual(titles({ due: 'today' }), byToday, 'what is overdue and what is due today, overdue first; neither one without a due time nor a finished one');
  assert.deepEqual(titles({ due: 'week' }), ['明天零点的事', '下周四的事', '七天后的事'], 'what is due after today, up to seven days from now, where the week of the overview ends; a postponed one among them');
  // How the two lists stand to the figures: the first is everything counted as overdue or as due today, the second
  // is the week of the figures less what is due today, so that nothing is listed twice and nothing due is left out.
  const open = listTodos(db, {}, NOW).items;
  const dueBetween = (from, until) => new Set(open.filter((row) => row.dueAt !== null && row.dueAt >= from && row.dueAt < until).map((row) => row.title));
  const overdue = open.filter((row) => row.overdue).map((row) => row.title);
  assert.deepEqual(new Set(titles({ due: 'today' })), new Set([...overdue, ...dueBetween(dayStart, endOfToday)]));
  const week = dueBetween(NOW, NOW + 7 * DAY);
  for (const one of dueBetween(dayStart, endOfToday)) week.delete(one);
  assert.deepEqual(new Set(titles({ due: 'week' })), week);
  assert.deepEqual(todosOverview(db, NOW).counts, { pending: 1, active: 6, snoozed: 2, overdue: 2, today: 3, week: 5, delegated: 0, delegatedDue: 0 });
  // Midnight loses nothing: what was due tonight and is not done is in the list the next morning, as overdue.
  const tomorrow = titles({ due: 'today' }, endOfToday);
  assert.deepEqual(tomorrow, [...byToday, '明天零点的事']);
  assert.deepEqual(titles({ due: 'week' }, endOfToday), ['下周四的事', '七天后的事', '七天开外的事']);
  // A window goes with any state - a postponed one, and the finished ones too - and is paged like any list.
  assert.deepEqual(titles({ due: 'today', status: 'pending' }), ['今天早上过了点的事']);
  assert.deepEqual(titles({ due: 'week', snoozed: 1 }), ['下周四的事']);
  assert.deepEqual(titles({ due: 'today', status: 'closed' }), ['今天到期却办完的事']);
  assert.deepEqual(titles({ due: 'week', status: 'closed' }), []);
  const first = listTodos(db, { due: 'today', limit: 3 }, NOW);
  assert.equal(first.next !== null, true);
  const second = listTodos(db, { due: 'today', limit: 3, cursor: first.next }, NOW);
  assert.deepEqual([...first.items, ...second.items].map((row) => row.title), byToday);
  assert.equal(second.next, null);
  // A window that is not one of the two is refused, not read as the whole list; nor is a name every object has.
  for (const due of ['month', 'toString', '']) assert.throws(() => listTodos(db, { due }, NOW), RefusedError);
});

test('the detail shows where it came from: the messages, their conversations, who sent them', () => {
  const { db, seed, chat, other, messageId, make } = setup();
  const second = seed.message(chat, { text: '同一件事在另一个渠道又说了一遍', from: other, at: NOW - HOUR });
  const id = make({ dueAt: NOW + DAY, dueText: '明天17:00前', confidence: 0.9, tier: 'medium' });
  db.prepare('INSERT INTO todo_sources (todo_id, message_id, role, at) VALUES (?, ?, ?, ?)').run(id, second, 'duplicate', NOW);
  const detail = todoDetail(db, id, NOW);
  assert.equal(detail.id, id);
  assert.equal(detail.title, '提交报表');
  assert.equal(detail.sources.length, 2);
  const [origin] = detail.sources;
  assert.deepEqual(
    [origin.messageId, origin.role, origin.channel, origin.conversationTitle, origin.senderName, origin.text.length <= 200],
    [messageId, 'origin', 'wecom', 'Work', 'Colleague', true],
  );
  assert.equal(detail.sources[1].role, 'duplicate');
  assert.deepEqual(detail.events.map((one) => one.action), ['made']);
  assert.equal(todoDetail(db, 99999, NOW), null);
});

test('the overview counts what is waiting, due today, this week and overdue', () => {
  const { db, make } = setup();
  make({ title: '待确认' });
  make({ title: '进行中', status: 'active', dueAt: NOW + 3 * HOUR });
  make({ title: '已延后', status: 'snoozed' });
  make({ title: '已逾期', status: 'active', dueAt: NOW - HOUR });
  make({ title: '下周', status: 'active', dueAt: NOW + 3 * DAY });
  make({ title: '明年', status: 'active', dueAt: NOW + 40 * DAY });
  make({ title: '已完成', status: 'done' });
  db.prepare("INSERT INTO reminders (todo_id, kind, text, notify_at, status, created_at, sent_at) VALUES (NULL, 'digest', ?, ?, 'sent', ?, ?)").run('今天 2 件、逾期 1 件；昨天新增 0 条，其中 0 条待确认', NOW, NOW, NOW);
  const view = todosOverview(db, NOW);
  assert.deepEqual(view.counts, { pending: 1, active: 4, snoozed: 1, overdue: 1, today: 2, week: 2, delegated: 0, delegatedDue: 0 });
  assert.deepEqual(view.digest, { at: NOW, text: '今天 2 件、逾期 1 件；昨天新增 0 条，其中 0 条待确认' });
  assert.deepEqual(view.recent, []);
});

test('usage of the day is added up from the calls that were made', () => {
  const { db } = setup();
  const put = db.prepare('INSERT INTO ai_jobs (kind, status, model, input_hash, items, input_tokens, output_tokens, took_ms, error, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  put.run('extract', 'ok', 'glm-5.4', 'a', 3, 100, 50, 10, '', NOW - 2000);
  put.run('extract', 'error', 'glm-5.4', 'b', 2, 0, 0, 0, 'network', NOW - 1000);
  put.run('extract', 'ok', 'glm-5.4', 'c', 1, 10, 5, 1, '', NOW - DAY);
  const config = { ai: { apiKey: 'k' } };
  // What the chain says of whether anything can be asked.
  let usable = true;
  const ready = () => usable;
  const usage = todoUsage(db, { config, now: NOW, ready });
  assert.deepEqual([usage.on, usage.hasKey, usage.state], [true, true, 'ok']);
  assert.deepEqual(usage.today, { calls: 2, tokens: 150, items: 5 });
  assert.equal(usage.lastCallAt, NOW - 1000);
  assert.equal(usage.lastError, 'network');
  // Only the finding's own calls are the day's calls (2026-12-21): a model tested from the page is written to the same table, and is none of these.
  for (let index = 0; index < 30; index += 1) put.run('probe', 'ok', 'm', `probe-${index}`, 0, 9000, 9000, 1, '', NOW - 500);
  put.run('probe', 'error', 'm', 'probe-failed', 0, 0, 0, 1, 'timeout', NOW - 250);
  const same = todoUsage(db, { config, now: NOW, ready });
  assert.deepEqual([same.today, same.lastCallAt, same.lastError, same.state], [{ calls: 2, tokens: 150, items: 5 }, NOW - 1000, 'network', 'ok']);
  // Whether a model can be asked is the chain's to say, not the one key's: a model added on the page with a key of its own is enough.
  config.ai.apiKey = '';
  assert.equal(todoUsage(db, { config, now: NOW, ready }).state, 'ok');
  usable = false;
  assert.equal(todoUsage(db, { config, now: NOW, ready }).state, 'no key');
  // The purpose is not the read module's to name: it asks `ready` nothing, and the route answers for the finding alone.
  assert.equal(todoUsage(db, { config, now: NOW, ready: () => false }).hasKey, false);
  assert.equal(todoUsage(db, { config: { ai: { apiKey: '' } }, now: NOW }).state, 'no key', 'and where no chain is given, the one key is read as before');
  usable = true;
  config.ai.apiKey = 'k';
  db.prepare("INSERT INTO settings (key, value) VALUES ('todo.enabled', 'false')").run();
  assert.equal(todoUsage(db, { config, now: NOW }).state, 'off');
  db.prepare("UPDATE settings SET value = 'true' WHERE key = 'todo.enabled'").run();
  // Nothing is set against a cap since 2026-12-28: a day of two hundred thousand tokens is still one the model can be asked on, and the count is told.
  put.run('extract', 'ok', 'glm-5.4', 'd', 1, 200000, 0, 1, '', NOW - 500);
  const busy = todoUsage(db, { config, now: NOW });
  assert.deepEqual([busy.state, busy.today, busy.lastCallAt, 'caps' in busy], ['ok', { calls: 3, tokens: 200150, items: 6 }, NOW - 500, false]);
});

test('work given out is told apart: it is in none of the owner’s counts nor in the two lists of the clock, and has counts of its own', () => {
  const { db, make } = setup();
  const mine = make({ title: '我自己的', status: 'active', dueAt: NOW + HOUR });
  const given = make({ title: '交给张三', status: 'active', assignee: '张三', dueAt: NOW + HOUR });
  const givenLate = make({ title: '交给李四', status: 'active', assignee: '李四', dueAt: NOW - HOUR });
  const givenWaiting = make({ title: '交给王五', assignee: '王五' });
  const givenNextWeek = make({ title: '交给赵六', status: 'active', assignee: '赵六', dueAt: NOW + 3 * DAY });
  assert.deepEqual(todosOverview(db, NOW).counts, {
    pending: 1,
    active: 1,
    snoozed: 0,
    overdue: 0,
    today: 1,
    week: 1,
    delegated: 3,
    delegatedDue: 2,
  }, 'what waits for the owner’s yes counts as waiting; work given out is counted apart, with what is due by today');
  assert.deepEqual(listTodos(db, { due: 'today' }, NOW).items.map((one) => one.id), [mine], 'the list of today is what the owner has to do');
  assert.deepEqual(listTodos(db, { due: 'week' }, NOW).items, [], 'what is due today is not in the week after it, and work given out that is due in three days is in neither');
  // The whole open list carries it, with whom it was given to and when the other side last said it was done.
  const open = listTodos(db, {}, NOW).items;
  assert.deepEqual(open.map((one) => [one.id, one.assignee, one.evidenceAt]).sort(), [[mine, '', null], [given, '张三', null], [givenLate, '李四', null], [givenWaiting, '王五', null], [givenNextWeek, '赵六', null]].sort());
  assert.equal([given, givenLate, givenWaiting].every((id) => open.some((one) => one.id === id)), true);
});

test('an event that points at a message brings it along: the other side’s word that work given out is done', () => {
  const { db, make, chat, other } = setup();
  const given = make({ title: '交给张三', status: 'active', assignee: '张三' });
  const word = db.prepare('INSERT INTO messages (channel, conv_id, ext_uid, sender_id, sender_name, sent_at, type, synced_at, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run('wecom', chat, 'the-word', other, '张三', NOW, 'text', NOW, '张三说：整改报告已经提交了').lastInsertRowid;
  db.prepare("INSERT INTO todo_events (todo_id, action, reason, at, message_id) VALUES (?, 'evidence', '说已完成', ?, ?)").run(given, NOW, word);
  const event = todoDetail(db, given, NOW).events.find((one) => one.action === 'evidence');
  assert.deepEqual([event.action, event.reason, event.messageId], ['evidence', '说已完成', Number(word)]);
  assert.deepEqual(event.message, { messageId: Number(word), conversationId: chat, conversationTitle: 'Work', senderName: '张三', sentAt: NOW, text: '张三说：整改报告已经提交了' });
  // An event of the owner's own has no message, and says so.
  db.prepare("INSERT INTO todo_events (todo_id, action, reason, at) VALUES (?, 'confirmed', '', ?)").run(given, NOW);
  assert.deepEqual(todoDetail(db, given, NOW).events.map((one) => [one.action, one.messageId ?? null, one.message ?? null]), [['made', null, null], ['evidence', Number(word), event.message], ['confirmed', null, null]]);
});

test('a to-do carries the last thing the other side said of work given out, and nothing where nothing was said', () => {
  const { db, make, chat, other } = setup();
  const given = make({ title: '交给张三', status: 'active', assignee: '张三' });
  const untouched = make({ title: '交给李四', status: 'active', assignee: '李四' });
  const mine = make({ title: '我自己的', status: 'active' });
  const word = (text) =>
    db.prepare('INSERT INTO messages (channel, conv_id, ext_uid, sender_id, sender_name, sent_at, type, synced_at, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run('wecom', chat, `word-${text.length}`, other, '张三', NOW, 'text', NOW, text).lastInsertRowid;
  const last = (id) => [listTodos(db, {}, NOW).items.find((one) => one.id === id).evidenceReason, todoDetail(db, id, NOW).evidenceReason];
  assert.deepEqual([last(given), last(untouched), last(mine)], [[null, null], [null, null], [null, null]]);
  db.prepare("INSERT INTO todo_events (todo_id, action, reason, at, message_id) VALUES (?, 'evidence', '对方说已完成', ?, ?)").run(given, NOW, word('整改报告已经提交了'));
  assert.deepEqual(last(given), ['对方说已完成', '对方说已完成'], 'in the list and in the detail alike');
  // What was said last is what is carried, whatever came before it; and an event of another kind after it changes nothing.
  db.prepare("INSERT INTO todo_events (todo_id, action, reason, at, message_id) VALUES (?, 'evidence', '对方发来了文件', ?, ?)").run(given, NOW, word('报告见附件'));
  db.prepare("INSERT INTO todo_events (todo_id, action, reason, at) VALUES (?, 'snoozed', '下周再看', ?)").run(given, NOW);
  assert.deepEqual([last(given), last(untouched)], [['对方发来了文件', '对方发来了文件'], [null, null]]);
});

test('a piece given out that was put off before the owner said yes still waits: it is told apart on its row, and is in no count of work given out', () => {
  // Found in review on 2026-12-19: cut by status alone, such a piece stood with the confirmed ones and was counted as not closed.
  const { db, make } = setup();
  const putOff = make({ title: '交给王五', assignee: '王五' });
  snoozeTodo(db, putOff, { until: NOW + DAY, now: NOW });
  const running = make({ title: '交给张三', status: 'active', assignee: '张三', dueAt: NOW + HOUR });
  const confirmedThenPutOff = make({ title: '交给李四', assignee: '李四' });
  confirmTodo(db, confirmedThenPutOff, { now: NOW });
  snoozeTodo(db, confirmedThenPutOff, { until: NOW + DAY, now: NOW });
  const own = make({ title: '我自己的', status: 'active', dueAt: NOW + HOUR });
  const byId = (id) => listTodos(db, {}, NOW).items.find((one) => one.id === id);
  assert.deepEqual([byId(putOff), byId(running), byId(confirmedThenPutOff), byId(own)].map((one) => [one.status, one.confirmed]), [
    ['snoozed', false],
    ['active', true],
    ['snoozed', true],
    ['active', true],
  ]);
  assert.deepEqual(todosOverview(db, NOW).counts, { pending: 1, active: 1, snoozed: 0, overdue: 0, today: 1, week: 1, delegated: 2, delegatedDue: 1 }, 'what waits for his yes counts as waiting; work given out is what he said yes to');
  assert.equal(todoDetail(db, putOff, NOW).confirmed, false);
  // Two more shapes (found in review on 2026-12-19): cancelled and reopened before it was ever confirmed, which is his
  // yes; and confirmed, the yes taken back, and then put off, which waits again.
  const reopened = make({ title: '交给赵六', assignee: '赵六' });
  cancelTodo(db, reopened, { now: NOW });
  reopenTodo(db, reopened, { now: NOW });
  const takenBack = make({ title: '交给孙七', assignee: '孙七' });
  confirmTodo(db, takenBack, { now: NOW });
  undoTodo(db, takenBack, { now: NOW });
  snoozeTodo(db, takenBack, { until: NOW + DAY, now: NOW });
  assert.deepEqual([byId(reopened), byId(takenBack)].map((one) => [one.status, one.confirmed]), [
    ['active', true],
    ['snoozed', false],
  ]);
  // And one put off while it waited, closed from there and taken back by an undo: as it was, waiting still.
  const backAgain = make({ title: '交给周八', assignee: '周八' });
  snoozeTodo(db, backAgain, { until: NOW + DAY, now: NOW });
  doneTodo(db, backAgain, { now: NOW + 60000 });
  undoTodo(db, backAgain, { now: NOW + 120000 });
  assert.deepEqual([byId(backAgain).status, byId(backAgain).confirmed], ['snoozed', false]);
  assert.deepEqual(todosOverview(db, NOW).counts, { pending: 3, active: 1, snoozed: 0, overdue: 0, today: 1, week: 1, delegated: 3, delegatedDue: 1 }, 'three wait for his yes, and three are what he said yes to');
});

test('what is finished, cancelled or expired is listed the last closed first, page by page', () => {
  // 2026-12-21, the owner's decision. Before, that list went by when the to-do was due or made, the earliest first,
  // thirty on a page in the page, so the one just closed stood wherever that time put it, and left the first page
  // once thirty others were due or made earlier (found in review on 2026-12-21: an overdue one done just now stood
  // first there, and only one made or due lately was on the last page). Here when each was made, when it was due
  // and when it was closed all run differently, so that only the closing gives the order.
  const { db, make } = setup();
  // Closed in this order; made in the order first, third, last, second; due in the order second, last, first, third.
  const first = make({ title: '头一个关掉的事', dueAt: NOW + 4 * DAY, now: NOW - 10 * DAY });
  doneTodo(db, first, { now: NOW - 5 * DAY });
  const third = make({ title: '第三个关掉的事', dueAt: NOW + 8 * DAY, now: NOW - 9 * DAY });
  db.prepare("UPDATE todos SET status = 'expired', updated_at = ? WHERE id = ?").run(NOW - 3 * DAY, third);
  const last = make({ title: '逾期很久、最后才关掉的事', dueAt: NOW - 4 * DAY, now: NOW - 8 * DAY });
  doneTodo(db, last, { now: NOW - 60000 });
  const second = make({ title: '第二个关掉的事', dueAt: NOW - 9 * DAY, now: NOW - 7 * DAY });
  cancelTodo(db, second, { now: NOW - 4 * DAY });
  const pageOf = (query) => listTodos(db, { status: 'closed', ...query }, NOW);
  assert.deepEqual(pageOf({}).items.map((row) => row.id), [last, third, second, first], 'the last closed first, whatever the to-do was made or due');
  const one = pageOf({ limit: 2 });
  const two = pageOf({ limit: 2, cursor: one.next });
  assert.deepEqual([one.items.map((row) => row.id), two.items.map((row) => row.id)], [[last, third], [second, first]], 'the last two closed, then the two before them');
  assert.deepEqual([one.next !== null, two.next], [true, null], 'a page after the first, and none after the last');
  // What is still open is ordered as it always was: overdue first, then by when it is due.
  const later = make({ title: '后天的事', dueAt: NOW + 2 * DAY });
  const soon = make({ title: '明天的事', dueAt: NOW + DAY });
  assert.deepEqual(listTodos(db, { limit: 5 }, NOW).items.map((row) => row.id), [soon, later]);
});

test('two closed at one moment stand the newer-made first, and one closed again stands where its last closing puts it', () => {
  const { db, make } = setup();
  const earlier = make({ title: '先做的事' });
  doneTodo(db, earlier, { now: NOW - 3 * DAY });
  const later = make({ title: '后做的事' });
  doneTodo(db, later, { now: NOW - 3 * DAY });
  reopenTodo(db, earlier, { now: NOW - 2 * DAY });
  doneTodo(db, earlier, { now: NOW - 60000 });
  const one = make({ title: '同刻关掉的一' });
  doneTodo(db, one, { now: NOW - HOUR });
  const two = make({ title: '同刻关掉的二' });
  doneTodo(db, two, { now: NOW - HOUR });
  assert.deepEqual(listTodos(db, { status: 'closed' }, NOW).items.map((row) => row.id), [earlier, two, one, later]);
  // The same by pages of two: the cursor tells two of one moment apart.
  const page = listTodos(db, { status: 'closed', limit: 2 }, NOW);
  assert.deepEqual([page.items.map((row) => row.id), listTodos(db, { status: 'closed', limit: 2, cursor: page.next }, NOW).items.map((row) => row.id)], [[earlier, two], [one, later]]);
});

test('a state on its own keeps the order by when it is due; the finished with a window of the clock is the last closed first; with the postponed asked for, it is the list of the postponed', () => {
  // Found in review on 2026-12-21: the change decides all three, the documents say so, and nothing held them.
  const { db, make } = setup();
  const dueSoon = make({ title: '先到期、先办完的事', dueAt: NOW + DAY });
  const dueLater = make({ title: '后到期、后办完的事', dueAt: NOW + 2 * DAY });
  doneTodo(db, dueSoon, { now: NOW - 2 * DAY });
  doneTodo(db, dueLater, { now: NOW - DAY });
  assert.deepEqual(listTodos(db, { status: 'done' }, NOW).items.map((row) => row.id), [dueSoon, dueLater], 'a state on its own: by when it is due, as before, though the other was closed later');
  const page = listTodos(db, { status: 'done', limit: 1 }, NOW);
  assert.deepEqual([page.items.map((row) => row.id), listTodos(db, { status: 'done', limit: 1, cursor: page.next }, NOW).items.map((row) => row.id)], [[dueSoon], [dueLater]], 'and paged by the cursor of that order');
  // An overdue one made before one that is not overdue: their order puts the overdue first, the order of the finished would put the later-made first.
  const overdue = make({ title: '逾期了还延后着的事', status: 'snoozed', dueAt: NOW - HOUR, now: NOW - 2 * HOUR });
  const postponed = make({ title: '延后的事', status: 'snoozed' });
  assert.deepEqual(listTodos(db, { status: 'closed', snoozed: 1 }, NOW).items.map((row) => row.id), [overdue, postponed], 'the postponed asked for together with the finished: the list of the postponed, in their order');
  // Two due already, closed the other way round: within the window of today the last closed stands first.
  const closedLast = make({ title: '一小时前到期、刚办完的事', dueAt: NOW - HOUR });
  doneTodo(db, closedLast, { now: NOW - 60000 });
  const closedFirst = make({ title: '三小时前到期、昨天办完的事', dueAt: NOW - 3 * HOUR });
  doneTodo(db, closedFirst, { now: NOW - DAY });
  assert.deepEqual(listTodos(db, { status: 'closed', due: 'today' }, NOW).items.map((row) => row.id), [closedLast, closedFirst], 'the finished with a window of the clock: the last closed first there too');
});
