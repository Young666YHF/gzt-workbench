import test from 'node:test';
import assert from 'node:assert/strict';
import { BOARD_SQL, boardDay, boardMonth, boardStats, dayOf, earliestMonth } from '../../src/server/read/board.js';
import { RefusedError } from '../../src/server/read/errors.js';
import { todosOverview } from '../../src/server/read/todos.js';
import { cancelTodo, createTodo, doneTodo, reopenTodo, snoozeTodo } from '../../src/todo/store.js';
import { migrated } from '../helpers.js';
import { makeSeeder } from '../helpers/seed.js';

/**
 * What the board reads: a month, a day, and thirty days of it. Every name and word here is made up. The clock is
 * Thursday, 2026-12-17, ten in the morning; the finding of to-dos was installed on the 5th.
 */

const NOW = new Date(2026, 11, 17, 10, 0).getTime();
const DAY = 24 * 60 * 60 * 1000;
/** A moment on a day of December 2026. */
const T = (date, hours, minutes = 0) => new Date(2026, 11, date, hours, minutes).getTime();
/** How many of the owner's own to-dos are open, counted by hand. */
const OWN_OPEN = "SELECT count(*) AS n FROM todos WHERE status IN ('pending', 'active', 'snoozed') AND assignee = ''";
/** The four rows of the overdue, added up. */
const OVERDUE = (openAges) => openAges.filter((one) => !['notDue', 'noDue'].includes(one.bucket)).reduce((sum, one) => sum + one.count, 0);

function setup() {
  const db = migrated();
  const seed = makeSeeder(db);
  const owner = seed.person('Owner', { self: true });
  const other = seed.person('Colleague');
  const chat = seed.conversation({ title: 'Work', type: 'group' });
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('todo.installedAt', ?)").run(String(new Date(2026, 11, 5, 9).getTime()));
  /** A conversation of another channel: the seeder writes every conversation as the WeCom one, so the channel is changed where it stands. */
  const talk = (channel, type, title) => {
    const id = seed.conversation({ title, type });
    db.prepare('UPDATE conversations SET channel = ? WHERE id = ?').run(channel, id);
    return id;
  };
  /** One message from the colleague, on the channel of its conversation. */
  const say = (conv, { from = other, ...fields } = {}) => {
    const id = seed.message(conv, { from, ...fields });
    db.prepare('UPDATE messages SET channel = (SELECT channel FROM conversations WHERE id = ?) WHERE id = ?').run(conv, id);
    return id;
  };
  /** A to-do of the owner's own, waiting for the yes unless it says otherwise. */
  const make = (fields = {}) => createTodo(db, { title: '一件事', now: T(1, 9), ...fields });
  const count = (sql) => Number(db.prepare(sql).get().n);
  return { db, owner, other, chat, talk, say, make, count };
}

test('a month says, for each day with something in it, how much was finished and what came in on each channel; a notice or a taken-back message is no message', () => {
  const { db, chat, talk, say, owner, make } = setup();
  const mail = talk('mail', 'single', '值班安排');
  const qmx = talk('qmx', 'group', '科室群');
  say(chat, { text: '请于周五前提交整改报告。', at: T(16, 9) });
  say(chat, { text: '收到了', from: owner, at: T(16, 10) });
  say(chat, { text: '某某加入了群聊', at: T(16, 11), type: 'system' });
  say(chat, { text: '[已撤回消息]', at: T(16, 12), revoked: true });
  say(mail, { text: '关于值班安排的通知', at: T(17, 8) });
  say(qmx, { text: '明早九点开会', at: T(17, 9) });
  // The edges of the month: its first moment is in it, the first moment of the next month is not, for a message and for a finishing alike.
  const first = new Date(2027, 0, 1).getTime();
  say(chat, { text: '这个月的第一条', at: T(1, 0) });
  say(chat, { text: '下个月的第一条', at: first });
  const opened = make({ title: '这个月的第一刻完成的', status: 'active', now: T(1, 0) });
  doneTodo(db, opened, { now: T(1, 0) });
  const later = make({ title: '下个月的第一刻才完成的', status: 'active', now: T(1, 1) });
  doneTodo(db, later, { now: first });
  const month = boardMonth(db, { month: '2026-12', now: NOW });
  assert.deepEqual([month.month, month.first], ['2026-12', '2026-12']);
  assert.deepEqual(month.days, [
    { day: '2026-12-01', done: 1, messages: [{ channel: 'wecom', received: 1, sent: 0 }] },
    { day: '2026-12-16', done: 0, messages: [{ channel: 'wecom', received: 1, sent: 1 }] },
    { day: '2026-12-17', done: 0, messages: [{ channel: 'mail', received: 1, sent: 0 }, { channel: 'qmx', received: 1, sent: 0 }] },
  ]);
});

test('a day is the clock’s own: a second to midnight is of that day, and midnight is of the next', () => {
  const { db, chat, say } = setup();
  say(chat, { text: '第一条', at: T(16, 23, 59) + 59000 });
  say(chat, { text: '第二条', at: T(17, 0) });
  say(chat, { text: '上个月的最后一条', at: new Date(2026, 10, 30, 23, 59, 59).getTime() });
  const { days } = boardMonth(db, { month: '2026-12', now: NOW });
  assert.deepEqual(days.map((one) => [one.day, one.messages[0].received]), [['2026-12-16', 1], ['2026-12-17', 1]]);
});

test('a to-do finished twice in one day is one thing finished that day; finished on two days it is one on each', () => {
  const { db, make } = setup();
  const twice = make();
  doneTodo(db, twice, { now: T(16, 9) });
  reopenTodo(db, twice, { now: T(16, 10) });
  doneTodo(db, twice, { now: T(16, 11) });
  const again = make();
  doneTodo(db, again, { now: T(16, 15) });
  reopenTodo(db, again, { now: T(17, 8) });
  doneTodo(db, again, { now: T(17, 9) });
  const { days } = boardMonth(db, { month: '2026-12', now: NOW });
  assert.deepEqual(days.filter((one) => one.done > 0).map((one) => [one.day, one.done]), [['2026-12-16', 2], ['2026-12-17', 1]], 'two to-dos on the 16th, one of them finished twice there; one on the 17th');
});

test('a month before the first one, after this one, or one that is not a month is refused; the first month is where to-dos began, by what the workbench keeps, and reading it writes nothing', () => {
  const { db, make, count } = setup();
  assert.equal(earliestMonth(db, NOW), '2026-12');
  const rows = count('SELECT count(*) AS n FROM settings');
  for (const month of ['2026-11', '2027-01', '2026-13', '2026-1', 'abc']) assert.throws(() => boardMonth(db, { month, now: NOW }), RefusedError, month);
  assert.equal(count('SELECT count(*) AS n FROM settings'), rows, 'reading writes nothing');
  // Without the setting: the month of the oldest to-do; without a to-do: this month.
  db.prepare("DELETE FROM settings WHERE key = 'todo.installedAt'").run();
  assert.equal(earliestMonth(db, NOW), '2026-12', 'no to-do yet: this month');
  make({ now: new Date(2026, 10, 3, 8).getTime() });
  assert.equal(earliestMonth(db, NOW), '2026-11');
  assert.deepEqual(boardMonth(db, { month: '2026-11', now: NOW }), { month: '2026-11', first: '2026-11', days: [] });
  // Something that is no month at all, though it sorts between the first month and this one, is refused as such (and not read into a fault).
  for (const month of ['2026-11x', '2026-119', '2026-11 ']) assert.throws(() => boardMonth(db, { month, now: NOW }), RefusedError, month);
  // A setting that is not a moment is as good as none.
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('todo.installedAt', 'not a moment')").run();
  assert.equal(earliestMonth(db, NOW), '2026-11');
});

test('a day lists what was finished then and how it stands now, and what came in on each of the three channels, zeros included', () => {
  const { db, chat, talk, say, make, owner } = setup();
  const qmx = talk('qmx', 'group', '科室群');
  const own = make({ title: '提交整改报告', dueAt: T(15, 17, 30), dueText: '周五前' });
  const given = make({ title: '汇总各科室的表', assignee: '张三', status: 'active' });
  doneTodo(db, own, { now: T(16, 9) });
  doneTodo(db, given, { now: T(16, 10) });
  reopenTodo(db, own, { now: T(16, 11) });
  say(chat, { text: '请于周五前提交整改报告。', at: T(16, 9) });
  say(qmx, { text: '明早九点开会', at: T(16, 9, 5) });
  say(qmx, { text: '收到', from: owner, at: T(16, 10) });
  // What is not a message anyone read is not received, in a day any more than in a month.
  say(chat, { text: '某某加入了群聊', at: T(16, 11), type: 'system' });
  say(chat, { text: '[已撤回消息]', at: T(16, 12), revoked: true });
  const day = boardDay(db, { day: '2026-12-16', now: NOW });
  assert.deepEqual(day, {
    day: '2026-12-16',
    // In the order they were finished; what each is now.
    done: [
      { id: own, title: '提交整改报告', assignee: '', status: 'active', dueAt: T(15, 17, 30), dueText: '周五前' },
      { id: given, title: '汇总各科室的表', assignee: '张三', status: 'done', dueAt: null, dueText: '' },
    ],
    messages: [
      { channel: 'wecom', received: 1, sent: 0 },
      { channel: 'mail', received: 0, sent: 0 },
      { channel: 'qmx', received: 1, sent: 1 },
    ],
  });
});

test('a day that is not a real one, before the first one or after today is refused', () => {
  const { db } = setup();
  for (const day of ['2026-02-30', '2026-12-04', '2026-12-18', '20261101', 'abc']) assert.throws(() => boardDay(db, { day, now: NOW }), RefusedError, day);
  assert.equal(boardDay(db, { day: '2026-12-05', now: NOW }).day, '2026-12-05', 'the day to-dos began is the first one');
  assert.deepEqual(boardDay(db, { day: '2026-12-17', now: NOW }).messages.map((one) => one.received), [0, 0, 0]);
  // A year of two figures is not a year: left to the clock it is a day of the 1900s, in the same month.
  for (const day of ['0026-12-05', '0000-12-05']) assert.equal(dayOf(day), null, day);
});

test('a to-do finished twice in one day is one row in the list of that day, in the order of its first finishing', () => {
  const { db, make } = setup();
  const twice = make({ title: '一天里完成了两次的', status: 'active' });
  const once = make({ title: '完成了一次的', status: 'active' });
  doneTodo(db, twice, { now: T(16, 9) });
  doneTodo(db, once, { now: T(16, 10) });
  reopenTodo(db, twice, { now: T(16, 11) });
  doneTodo(db, twice, { now: T(16, 12) });
  const { done } = boardDay(db, { day: '2026-12-16', now: NOW });
  assert.deepEqual(done.map((one) => [one.id, one.status]), [[twice, 'done'], [once, 'done']]);
});

test('the stats hold thirty days, zeros included, and count what was made by the day it was made, whatever it is now and whoever it is for', () => {
  const { db, make } = setup();
  const cancelled = make({ title: '后来取消了的事', status: 'active', now: T(10, 9) });
  cancelTodo(db, cancelled, { now: T(11, 9) });
  make({ title: '派出去的事', assignee: '李四', status: 'active', now: T(12, 9) });
  make({ now: T(17, 8) });
  make({ now: new Date(2026, 10, 17, 8).getTime() });
  const stats = boardStats(db, { now: NOW });
  assert.deepEqual([stats.from, stats.to, stats.days.length], ['2026-11-18', '2026-12-17', 30]);
  assert.deepEqual([stats.days[0].day, stats.days.at(-1).day], ['2026-11-18', '2026-12-17']);
  assert.deepEqual(stats.days.filter((one) => one.created > 0).map((one) => [one.day, one.created]), [['2026-12-10', 1], ['2026-12-12', 1], ['2026-12-17', 1]]);
  assert.deepEqual(stats.days[0], { day: '2026-11-18', created: 0, done: 0, messages: [{ channel: 'wecom', received: 0 }, { channel: 'mail', received: 0 }, { channel: 'qmx', received: 0 }] });
});

test('a total is the days added up: finished yesterday, reopened and finished again today is two; twice in one day is one', () => {
  const { db, make } = setup();
  const twice = make();
  doneTodo(db, twice, { now: T(16, 9) });
  reopenTodo(db, twice, { now: T(16, 10) });
  doneTodo(db, twice, { now: T(16, 11) });
  const again = make();
  doneTodo(db, again, { now: T(16, 15) });
  reopenTodo(db, again, { now: T(17, 8) });
  doneTodo(db, again, { now: T(17, 9) });
  const { days } = boardStats(db, { now: NOW });
  assert.deepEqual(days.filter((one) => one.done > 0).map((one) => [one.day, one.done]), [['2026-12-16', 2], ['2026-12-17', 1]]);
});

test('the open to-dos fall each into one of six rows by how long they have waited, and the four rows of the overdue are what the page of to-dos counts as overdue', () => {
  const { db, make, count } = setup();
  const due = (at) => make({ status: 'active', dueAt: at });
  // One on each line: fifteen, eight and four days overdue, a moment overdue, due this very moment, and without a due time.
  for (const [bucket, at] of [['over14', NOW - 15 * DAY], ['8to14', NOW - 8 * DAY], ['4to7', NOW - 4 * DAY], ['1to3', NOW - 1], ['notDue', NOW], ['noDue', null]]) due(at);
  // A moment before a line it is still of the row before.
  due(NOW - 15 * DAY + 1);
  due(NOW - 8 * DAY + 1);
  due(NOW - 4 * DAY + 1);
  due(NOW - 30 * DAY);
  make({ title: '待确认的', status: 'pending' });
  // Put off, and so still open: it waits in the row of its due time.
  const putOff = make({ title: '延后了的', status: 'active', dueAt: NOW - 6 * DAY });
  snoozeTodo(db, putOff, { until: NOW + DAY, now: NOW });
  // Not the owner's own, or not open: in no row.
  make({ title: '派给别人的', status: 'active', assignee: '王五', dueAt: NOW - DAY });
  make({ title: '办完的', status: 'done', dueAt: NOW - DAY });
  const { openAges } = boardStats(db, { now: NOW });
  assert.deepEqual(openAges, [
    { bucket: 'over14', count: 2 },
    { bucket: '8to14', count: 2 },
    { bucket: '4to7', count: 3 },
    { bucket: '1to3', count: 2 },
    { bucket: 'notDue', count: 1 },
    { bucket: 'noDue', count: 2 },
  ]);
  assert.equal(openAges.reduce((sum, one) => sum + one.count, 0), count(OWN_OPEN));
  assert.equal(OVERDUE(openAges), todosOverview(db, NOW).counts.overdue);
  // Nothing of the owner's own open: six zeros, in the same order. (A to-do put off has two events; they go before their to-do.)
  const ownOpen = 'WHERE todo_id IN (SELECT id FROM todos WHERE status IN (\'pending\', \'active\', \'snoozed\') AND assignee = \'\')';
  db.prepare(`DELETE FROM todo_events ${ownOpen}`).run();
  db.prepare("DELETE FROM todos WHERE status IN ('pending', 'active', 'snoozed') AND assignee = ''").run();
  assert.deepEqual(boardStats(db, { now: NOW }).openAges, [
    { bucket: 'over14', count: 0 },
    { bucket: '8to14', count: 0 },
    { bucket: '4to7', count: 0 },
    { bucket: '1to3', count: 0 },
    { bucket: 'notDue', count: 0 },
    { bucket: 'noDue', count: 0 },
  ]);
});

test('the work given out: how many are open, as the page of to-dos counts; how many are due with no word back; and the five most pressing, the due ones with no word first', () => {
  const { db, make } = setup();
  const given = (title, dueAt) => make({ title, status: 'active', assignee: '张三', dueAt });
  const a = given('前天就到期，没回话', NOW - 2 * DAY);
  const b = given('更早到期，回过话', NOW - 3 * DAY);
  db.prepare('UPDATE todos SET evidence_at = ? WHERE id = ?').run(T(16, 9), b);
  const c = given('今天到期', T(17, 18));
  const d = given('下周到期', NOW + 3 * DAY);
  const e = given('没写截止', null);
  const f = given('昨天到期，没回话', NOW - DAY);
  make({ title: '自己的事', status: 'active', dueAt: NOW - DAY });
  make({ title: '还没说是的', status: 'pending', assignee: '赵六', dueAt: NOW - DAY });
  // Put off before the yes was said: it still waits, and is not among the open work given out.
  const early = make({ title: '还没说是的就先延后了', status: 'pending', assignee: '钱七', dueAt: NOW - 2 * DAY });
  snoozeTodo(db, early, { until: NOW + DAY, now: NOW });
  const { given: work } = boardStats(db, { now: NOW });
  assert.deepEqual([work.open, work.dueWithoutWord], [todosOverview(db, NOW).counts.delegated, 3]);
  assert.deepEqual([work.open, todosOverview(db, NOW).counts.delegated], [6, 6], 'the same six: said yes to and not closed');
  // Due and no word back, by when it is due; then one with a word back; the one without a due time is cut by the five.
  assert.deepEqual(work.mostPressing.map((one) => one.id), [a, f, c, d, b]);
  assert.deepEqual(work.mostPressing[0], { id: a, title: '前天就到期，没回话', assignee: '张三', status: 'active', dueAt: NOW - 2 * DAY, dueText: '', evidenceAt: null });
});

test('the conversations that came to the owner most in thirty days: groups and single chats only, five at the most, the older one first where two are alike', () => {
  const { db, chat, talk, say, owner } = setup();
  const notices = talk('wecom', 'app', '应用通知');
  const quiet = talk('qmx', 'single', '李四');
  for (let i = 0; i < 3; i += 1) say(chat, { text: '一件事', at: T(16, 8 + i) });
  for (let i = 0; i < 2; i += 1) say(quiet, { text: '另一件事', at: T(15, 8 + i) });
  for (let i = 0; i < 9; i += 1) say(notices, { text: '应用的通知', at: T(14, 8) + i * 60000 });
  say(chat, { text: '我自己发的', from: owner, at: T(16, 12) });
  say(quiet, { text: '系统提示', at: T(16, 12), type: 'system' });
  say(quiet, { text: '三十天以外的', at: T(17, 9) - 31 * DAY });
  const { busiest } = boardStats(db, { now: NOW });
  assert.deepEqual(busiest, [
    { conversationId: chat, channel: 'wecom', title: 'Work', received: 3 },
    { conversationId: quiet, channel: 'qmx', title: '李四', received: 2 },
  ]);
  // Five at the most, and where two are alike the one made first.
  const singles = [1, 2, 3, 4].map((n) => talk('qmx', 'single', `单聊${n}`));
  for (const one of singles) say(one, { text: '你好', at: T(16, 13) });
  const next = boardStats(db, { now: NOW }).busiest;
  assert.equal(next.length, 5);
  assert.deepEqual(next.slice(1).map((one) => one.conversationId), [quiet, ...singles.slice(0, 3)]);
});

test('the readings start from their indexes', () => {
  const { db } = setup();
  const plan = (sql, args) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(args).map((row) => row.detail).join(' / ');
  for (const name of ['monthMessages', 'dayMessages', 'busiest']) assert.match(plan(BOARD_SQL[name], { from: 1, until: 2 }), /messages_by_sent/, name);
  assert.match(plan(BOARD_SQL.openAges, { now: NOW }), /todos_by_state/);
});
