import test from 'node:test';
import assert from 'node:assert/strict';
import { createReminders, digestWords } from '../../src/todo/reminders.js';
import { createTodo, doneTodo, editTodo, snoozeTodo, undoTodo } from '../../src/todo/store.js';
import { todoDetail, todosOverview } from '../../src/server/read/todos.js';
import { attachAsDuplicate } from '../../src/todo/merge.js';
import { migrated } from '../helpers.js';
import { makeSeeder } from '../helpers/seed.js';

/**
 * What is said when a to-do is due, and the morning report (the spec's 8.4, and the design's sixteenth section,
 * item 17). The clock is hand-turned, and the timers are the test's own.
 */

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const at = (day, hour, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();

function setup(start = at(9, 10)) {
  const db = migrated();
  const seed = makeSeeder(db);
  seed.person('Owner', { self: true });
  const other = seed.person('Colleague');
  const chat = seed.conversation({ title: 'Work' });
  const messageId = seed.message(chat, { text: '请于本周五17:00前提交报表', from: other, at: start - 60000 });
  let clock = start;
  const events = [];
  const timers = [];
  const reminders = createReminders({
    db,
    now: () => clock,
    publish: (event, data) => events.push({ event, data }),
    setTimer: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimer: () => {},
  });
  const make = (fields = {}) => createTodo(db, { title: '提交报表', fromMessageId: messageId, sources: [{ messageId, role: 'origin' }], now: fields.now ?? clock, ...fields });
  const rows = () => db.prepare('SELECT id, todo_id AS todoId, kind, notify_at AS notifyAt, status, text FROM reminders ORDER BY id').all().map((row) => ({ ...row }));
  const said = () => events.filter((one) => one.event === 'todo.due');
  const move = (ms) => {
    clock += ms;
  };
  return { db, reminders, make, rows, said, events, move, at: () => clock, timers };
}

test('a new to-do waiting to be confirmed is said at once, unless it is the quiet hours', () => {
  const { reminders, make, rows, said, move } = setup(at(9, 10));
  const id = make();
  reminders.tick();
  assert.deepEqual(rows().filter((row) => row.kind !== 'digest').map((row) => [row.todoId, row.kind, row.status]), [[id, 'pending', 'sent']]);
  assert.equal(said().filter((one) => one.data.kind !== 'digest').length, 1);
  assert.equal(said().find((one) => one.data.kind !== 'digest').data.kind, 'pending');
  // One made late at night waits for half past seven in the morning.
  const late = setup(at(9, 23));
  const other = late.make();
  late.reminders.tick();
  assert.equal(late.said().filter((one) => one.data.kind === 'pending').length, 0);
  assert.deepEqual(late.rows().filter((row) => row.kind === 'pending').map((row) => [row.todoId, row.notifyAt]), [[other, at(10, 7, 30)]]);
  late.move(at(10, 7, 30) - at(9, 23));
  late.reminders.tick();
  assert.equal(late.said().filter((one) => one.data.kind === 'pending').length, 1);
  // And it is not said twice.
  late.reminders.tick();
  assert.equal(late.said().filter((one) => one.data.kind === 'pending').length, 1);
});

test('with a due time: the morning of the day, two hours before, and every morning after it is overdue', () => {
  const { reminders, make, rows, said, move } = setup(at(9, 10));
  const id = make({ dueAt: at(11, 17), dueText: '本周五17:00前', status: 'active' });
  reminders.tick();
  const kinds = rows().filter((row) => row.todoId === id && row.kind !== 'digest').map((row) => [row.kind, row.notifyAt]);
  assert.deepEqual(kinds.sort(), [
    ['before_due', at(11, 15)],
    ['due_day', at(11, 9)],
  ]);
  move(at(11, 9) - at(9, 10));
  reminders.tick();
  const saidTodos = () => said().filter((one) => one.data.kind !== 'digest').map((one) => one.data.kind);
  assert.deepEqual(saidTodos(), ['due_day']);
  move(6 * HOUR);
  reminders.tick();
  assert.deepEqual(saidTodos(), ['due_day', 'before_due']);
  // The day after it is overdue, and every day after that, at nine.
  move(at(12, 9) - at(11, 15));
  reminders.tick();
  assert.deepEqual(saidTodos(), ['due_day', 'before_due', 'overdue']);
  move(DAY);
  reminders.tick();
  assert.deepEqual(saidTodos(), ['due_day', 'before_due', 'overdue', 'overdue']);
  assert.equal(said().filter((one) => one.data.kind === 'overdue').length, 2);
  // A due time whose morning is already past gets no reminder for that morning.
  const late = setup(at(11, 10));
  late.make({ dueAt: at(11, 17), status: 'active' });
  late.reminders.tick();
  assert.deepEqual(late.rows().filter((row) => row.kind !== 'digest').map((row) => row.kind), ['before_due']);
});

test('without a due time: a day after it was made', () => {
  const { reminders, make, rows, said, move } = setup(at(9, 10));
  const id = make({ status: 'active' });
  reminders.tick();
  const row = rows().find((one) => one.todoId === id);
  assert.deepEqual([row.kind, row.notifyAt], ['no_due', at(10, 10)]);
  move(DAY);
  reminders.tick();
  assert.equal(said().filter((one) => one.data.kind === 'no_due').length, 1);
});

test('the morning report at nine, in the words of the spec; one missed while the workbench was off is made when it starts', () => {
  assert.equal(digestWords({ today: 3, overdue: 1, addedYesterday: 4, pendingYesterday: 2 }), '今天 3 件、逾期 1 件；昨天新增 4 条，其中 2 条待确认');
  assert.equal(digestWords({ today: 0, overdue: 0, addedYesterday: 0, pendingYesterday: 0 }), '今天 0 件、逾期 0 件；昨天新增 0 条，其中 0 条待确认');
  const { reminders, make, said, move } = setup(at(9, 8, 59));
  make({ dueAt: at(9, 17), status: 'active' });
  reminders.tick();
  assert.equal(said().filter((one) => one.data.kind === 'digest').length, 0);
  move(60 * 1000);
  reminders.tick();
  const digest = said().find((one) => one.data.kind === 'digest');
  assert.ok(digest !== undefined, 'the report comes at nine');
  assert.equal(digest.data.text, '今天 1 件、逾期 0 件；昨天新增 0 条，其中 0 条待确认');
  // Started after nine: today's report had not gone out, so it goes out now.
  const late = setup(at(9, 10));
  late.reminders.start();
  const missed = late.said().find((one) => one.data.kind === 'digest');
  assert.ok(missed !== undefined);
  assert.equal(late.timers.at(-1).ms, 60 * 1000, 'and then once a minute');
  late.reminders.tick();
  assert.equal(late.said().filter((one) => one.data.kind === 'digest').length, 1, 'but only once a day');
});

test('what was missed while off is one line, not many', () => {
  const { reminders, make, said } = setup(at(9, 10));
  make();
  make({ title: '另一件事' });
  make({ title: '第三件事' });
  reminders.start();
  const lines = said().filter((one) => one.data.kind !== 'digest');
  assert.equal(lines.length, 1, 'three reminders missed are one line');
  assert.equal(lines[0].data.text, '你不在的时候有 3 条提醒');
  reminders.tick();
  assert.equal(said().filter((one) => one.data.kind !== 'digest').length, 1, 'and nothing is repeated');
});

test('what is finished or put off is no longer spoken of', () => {
  const { db, reminders, make, said, move } = setup(at(9, 10));
  const finished = make({ dueAt: at(9, 17), status: 'active' });
  const putOff = make({ title: '另一件事', dueAt: at(9, 16), status: 'active' });
  const kept = make({ title: '第三件事', dueAt: at(9, 18), status: 'active' });
  reminders.tick();
  // The first one is finished before its morning and its two-hours-before come; the second is put off until tomorrow.
  db.prepare("UPDATE todos SET status = 'done', done_at = ? WHERE id = ?").run(at(9, 11), finished);
  db.prepare("UPDATE todos SET status = 'snoozed', snooze_until = ? WHERE id = ?").run(at(10, 9), putOff);
  move(at(9, 15) - at(9, 10));
  reminders.tick();
  assert.deepEqual(said().filter((one) => one.data.todoId === finished).map((one) => one.data.kind), [], 'a finished one is not spoken of');
  assert.deepEqual(said().filter((one) => one.data.todoId === putOff), [], 'nor is one that is put off');
  assert.ok(said().some((one) => one.data.todoId === kept && one.data.kind === 'due_day') === false, 'the third is not due for hours');
  move(at(9, 16) - at(9, 15));
  reminders.tick();
  assert.equal(said().filter((one) => one.data.todoId === putOff).length, 0, 'its two-hours-before, come and gone while it was put off, is dropped');
  assert.equal(db.prepare('SELECT count(*) AS n FROM reminders WHERE todo_id = ? AND status = ?').get(putOff, 'pending').n, 0, 'nothing is left waiting to be said late');
  // Once it is back, what lies ahead is planned again; what is past is spoken of as overdue, and then every morning.
  move(at(10, 9) - at(9, 16));
  reminders.tick();
  assert.equal(db.prepare('SELECT status FROM todos WHERE id = ?').get(putOff).status, 'active');
  reminders.tick();
  assert.deepEqual(said().filter((one) => one.data.todoId === putOff).map((one) => one.data.kind), ['overdue'], 'it is nine, and it is overdue');
  reminders.tick();
  const next = db.prepare("SELECT notify_at AS at FROM reminders WHERE todo_id = ? AND status = 'pending'").get(putOff);
  assert.deepEqual([next === undefined ? null : next.at], [at(11, 9)], 'and tomorrow morning again');
});

test('a snoozed to-do comes back at its time; one waiting too long past its due time expires', () => {
  const { db, reminders, make, move, events } = setup(at(9, 10));
  const snoozed = make({ status: 'snoozed', now: at(9, 9) });
  db.prepare('UPDATE todos SET snooze_until = ? WHERE id = ?').run(at(9, 10, 1), snoozed);
  const old = make({ dueAt: at(1, 17), now: at(1, 10) });
  reminders.tick();
  assert.equal(db.prepare('SELECT status FROM todos WHERE id = ?').get(snoozed).status, 'snoozed');
  assert.equal(db.prepare('SELECT status FROM todos WHERE id = ?').get(old).status, 'expired', 'eight days past its due time');
  move(60 * 1000);
  reminders.tick();
  assert.equal(db.prepare('SELECT status FROM todos WHERE id = ?').get(snoozed).status, 'active');
  assert.equal(db.prepare('SELECT snooze_until FROM todos WHERE id = ?').get(snoozed).snooze_until, null);
  assert.ok(events.some((one) => one.event === 'todo.changed' && one.data.id === snoozed));
  assert.ok(events.some((one) => one.event === 'todo.changed' && one.data.id === old));
});

test('a to-do is spoken of once, not once a minute: the moment of its reminder is its own, not the tick\'s', () => {
  const { reminders, make, rows, said, move } = setup(at(9, 10));
  make();
  const old = make({ title: '两天前确认的事', status: 'active', now: at(7, 10) });
  for (const minutes of [0, 1, 2, 3]) {
    move(minutes * 60000);
    reminders.tick();
  }
  const mine = said().filter((one) => one.data.kind !== 'digest');
  assert.deepEqual(mine.map((one) => one.data.kind).sort(), ['no_due', 'pending'], 'each of the two is said once, over four minutes');
  assert.equal(rows().filter((row) => row.kind === 'pending').length, 1);
  assert.equal(rows().filter((row) => row.kind === 'no_due').length, 1);
  assert.equal(mine.find((one) => one.data.kind === 'no_due').data.todoId, old);
});

test('the sentence of the morning report is kept, for whoever opens the workbench later', () => {
  const { db, reminders, make, at: now } = setup(at(9, 10));
  make({ dueAt: at(9, 17), status: 'active' });
  reminders.tick();
  assert.equal(todosOverview(db, now()).digest.text, '今天 1 件、逾期 0 件；昨天新增 0 条，其中 0 条待确认');
});

test('a to-do that was waiting to be confirmed comes back to waiting after its postponement', () => {
  const { db, reminders, make, move, at: now } = setup(at(9, 10));
  const status = (id) => db.prepare('SELECT status FROM todos WHERE id = ?').get(id).status;
  const waiting = make();
  snoozeTodo(db, waiting, { until: 'tonight', now: now() });
  assert.equal(status(waiting), 'snoozed');
  move(at(9, 20) - at(9, 10));
  reminders.tick();
  assert.equal(status(waiting), 'pending', 'it was never confirmed, and does not become so by being put off');
  // One that was running before goes back to running.
  const running = make({ status: 'active' });
  snoozeTodo(db, running, { until: '1h', now: now() });
  move(HOUR);
  reminders.tick();
  assert.equal(status(running), 'active');
});

test('the reminders planned for a due time are dropped when the due time is changed', () => {
  const { db, reminders, make, rows, said, move, at: now } = setup(at(9, 10));
  const id = make({ dueAt: at(9, 16), status: 'active' });
  reminders.tick();
  assert.equal(rows().filter((row) => row.todoId === id && row.kind === 'before_due' && row.status === 'pending').length, 1);
  editTodo(db, id, { dueAt: at(12, 17) }, { now: now() });
  assert.equal(rows().filter((row) => row.todoId === id && row.status === 'pending').length, 0, 'nothing is left planned for the old time');
  move(at(9, 14) - at(9, 10));
  reminders.tick();
  assert.equal(said().filter((one) => one.data.todoId === id).length, 0, 'the old two-hours-before is not said');
  assert.deepEqual(
    rows().filter((row) => row.todoId === id && row.status === 'pending').map((row) => [row.kind, row.notifyAt]).sort(),
    [
      ['before_due', at(12, 15)],
      ['due_day', at(12, 9)],
    ],
    'and the new time is planned instead',
  );
});

test('a to-do that had no due time and now has one does not also get the day-after reminder of having none', () => {
  const { db, reminders, make, rows, said, move, at: now } = setup(at(9, 10));
  const id = make({ status: 'active' });
  reminders.tick();
  const noDue = rows().filter((row) => row.todoId === id && row.kind === 'no_due' && row.status === 'pending');
  assert.equal(noDue.length, 1);
  editTodo(db, id, { dueAt: at(12, 17) }, { now: now() });
  assert.equal(rows().filter((row) => row.todoId === id && row.kind === 'no_due' && row.status === 'pending').length, 0, 'the day-after reminder of having no due time is dropped');
  move(DAY);
  reminders.tick();
  assert.equal(said().filter((one) => one.data.todoId === id && one.data.kind === 'no_due').length, 0, 'and it is not said');
});

test('undoing a finish after a postponed to-do has come back takes it to where it was before the postponement', () => {
  const { db, reminders, make, move, at: now } = setup(at(9, 10));
  const id = make({ status: 'active' });
  snoozeTodo(db, id, { until: '1h', now: now() });
  move(HOUR);
  reminders.tick();
  assert.equal(db.prepare('SELECT status FROM todos WHERE id = ?').get(id).status, 'active');
  doneTodo(db, id, { now: now() });
  undoTodo(db, id, { now: now() });
  const row = db.prepare('SELECT status, snooze_until AS snoozeUntil FROM todos WHERE id = ?').get(id);
  assert.deepEqual([row.status, row.snoozeUntil], ['active', null], 'not "put off" with nothing to wake it');
});

test('the tick comes back every minute, whoever calls it', () => {
  const { reminders, timers } = setup(at(9, 10));
  reminders.start();
  assert.deepEqual([timers.length, timers[0].ms], [1, 60000]);
  timers[0].fn();
  assert.equal(timers.length, 2, 'the next minute is armed again');
});

test('when a duplicate brings a clearer due time, what was planned for the old one is dropped', () => {
  const { db, reminders, make, rows, at: now } = setup(at(9, 10));
  const id = make({ dueAt: at(11, 17, 30), dueText: '本周五', status: 'active' });
  reminders.tick();
  assert.equal(rows().filter((row) => row.todoId === id && row.status === 'pending').length, 2);
  attachAsDuplicate(db, id, { messageId: 1, dueAt: at(11, 15), dueText: '本周五15:00前', now: now() });
  assert.equal(rows().filter((row) => row.todoId === id && row.status === 'pending').length, 0);
});
test('a morning report caught up at night waits for the morning, like every other reminder', () => {
  const { reminders, said, move, rows } = setup(at(9, 22));
  reminders.start();
  assert.equal(said().filter((one) => one.data.kind === 'digest').length, 0, 'not at ten at night');
  const row = rows().find((one) => one.kind === 'digest');
  assert.equal(row.notifyAt, at(10, 7, 30), 'but at half past seven in the morning');
  move(at(10, 7, 30) - at(9, 22));
  reminders.tick();
  assert.equal(said().filter((one) => one.data.kind === 'digest').length, 1, 'and it is said then');
});

test('a reminder of work given out says whom it was given to and that it is not closed yet; the report counts it apart', () => {
  // Given to 张三, due the next day at three: said of that morning, two hours before, and every morning once overdue.
  const { db, reminders, make, rows, said, move } = setup(at(10, 8, 59));
  const waiting = make({ title: '核对台账', assignee: '李四' });
  const running = make({ title: '提交整改报告', status: 'active', assignee: '张三', dueAt: at(10, 15) });
  // And one with no due time is said of a day after it was made.
  const noDue = make({ title: '整理档案', status: 'active', assignee: '周八' });
  reminders.tick();
  assert.deepEqual(
    said().filter((one) => one.data.kind !== 'digest').map((one) => [one.data.todoId, one.data.kind, one.data.text]),
    [[waiting, 'pending', '有一件派给李四的活待你确认：核对台账']],
    'what waits for the owner’s yes is said of at once, as a to-do of his own is; what is not due yet is not',
  );
  move(60 * 1000);
  reminders.tick();
  move(4 * HOUR);
  reminders.tick();
  move(20 * HOUR);
  reminders.tick();
  assert.deepEqual(
    said().filter((one) => one.data.todoId === running).map((one) => [one.data.kind, one.data.text]),
    [
      ['due_day', '交给张三的「提交整改报告」今天到期，还没闭环'],
      ['before_due', '交给张三的「提交整改报告」两小时后到期，还没闭环'],
      ['overdue', '交给张三的「提交整改报告」已经逾期，还没闭环'],
    ],
  );
  // The sentence is kept with the reminder it belongs to, as the report’s is.
  assert.deepEqual(rows().filter((row) => row.todoId === running && row.kind === 'overdue').map((row) => row.text), ['交给张三的「提交整改报告」已经逾期，还没闭环']);
  assert.deepEqual(
    said().filter((one) => one.data.todoId === noDue).map((one) => [one.data.kind, one.data.text]),
    [['no_due', '交给周八的「整理档案」还没写截止时间，也还没闭环']],
    'a piece given out with no due time is said of a day after it was made, as a to-do of the owner\'s own is',
  );
  // The morning report counts what the owner has to do, and work given out apart.
  const report = said().filter((one) => one.data.kind === 'digest').at(-1).data.text;
  assert.equal(report, '今天 0 件、逾期 0 件；昨天新增 3 条，其中 1 条待确认；派出去还没闭环的 2 件');
  // What the overview keeps of the last things said carries the sentence too.
  assert.equal(todosOverview(db, at(11, 9)).recent.find((one) => one.kind === 'overdue').text, '交给张三的「提交整改报告」已经逾期，还没闭环');
});

test('a piece given out that was put off before the owner said yes is in no report as not closed', () => {
  // Found in review on 2026-12-19: it was counted among what he said yes to and has not closed.
  const { db, reminders, make, said, move } = setup(at(10, 8, 59));
  const waiting = make({ title: '核对台账', assignee: '李四' });
  snoozeTodo(db, waiting, { until: at(11, 9), now: at(10, 9) });
  move(60 * 1000);
  reminders.tick();
  const report = said().filter((one) => one.data.kind === 'digest').at(-1)?.data.text;
  assert.equal(report, '今天 0 件、逾期 0 件；昨天新增 0 条，其中 0 条待确认', 'nothing is said of work given out, for he has not said yes to it');
  // Its postponement over, it is waiting again, and the page reads it so: the awakening is no "yes".
  move(DAY);
  reminders.tick();
  assert.deepEqual([todoDetail(db, waiting, at()).status, todoDetail(db, waiting, at()).confirmed], ['pending', false]);
});

test('a piece given out that still waits for the owner’s yes past its due time is not expired', () => {
  // Found by the pages reviewer’s skeptic (2026-12-19): the rule for the owner’s own waiting to-dos - expired a week
  // past due, and from then on neither to reopen nor to undo - reached work he gave out himself, and the dispatch was
  // in no list and no count from then on. Work given out is his to keep track of: it waits until he says yes or no.
  const { db, reminders, make, move } = setup(at(9, 10));
  const waiting = make({ title: '提交整改报告', assignee: '张三', dueAt: at(1, 17), now: at(1, 10) });
  const old = make({ dueAt: at(1, 17), now: at(1, 10) });
  reminders.tick();
  assert.equal(db.prepare('SELECT status FROM todos WHERE id = ?').get(waiting).status, 'pending', 'still waiting for his yes, eight days past its due time');
  assert.equal(db.prepare('SELECT status FROM todos WHERE id = ?').get(old).status, 'expired', 'a to-do of his own that waited as long is expired, as before');
  move(30 * DAY);
  reminders.tick();
  assert.equal(db.prepare('SELECT status FROM todos WHERE id = ?').get(waiting).status, 'pending', 'and a month later still');
  assert.equal(todosOverview(db, at()).counts.pending, 1, 'and counted as waiting');
});
