import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cancelTodo,
  confirmTodo,
  createTodo,
  doneTodo,
  editTodo,
  ignoreTodo,
  mergeTodo,
  reopenTodo,
  snoozeTodo,
  snoozeUntil,
  TodoError,
  undoTodo,
} from '../../src/todo/store.js';
import { migrated } from '../helpers.js';
import { makeSeeder } from '../helpers/seed.js';

/**
 * What a to-do is and what the owner can do with it (the spec's 8.2 and 8.5, and the design's sixteenth section,
 * items 17 and 18). The clock is Wednesday, 2026-12-09, ten in the morning, unless a test moves it.
 */

const NOW = new Date(2026, 11, 9, 10, 0).getTime();
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const at = (day, hour, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();

function setup() {
  const db = migrated();
  const seed = makeSeeder(db);
  seed.person('Owner', { self: true });
  const other = seed.person('Colleague');
  const chat = seed.conversation({ title: 'Work', type: 'group' });
  const messageId = seed.message(chat, { text: '请于本周五17:00前提交报表', from: other, at: NOW - 60000 });
  const second = seed.message(chat, { text: '请于本周五17:00前提交报表', from: other, at: NOW - 30000 });
  db.prepare('INSERT INTO candidate_log (message_id, rule_score, tier, hits_json, scored_at) VALUES (?, ?, ?, ?, ?)').run(second, 0.8, 'send', '[]', NOW);
  const ruleIds = db.prepare("SELECT id FROM rules WHERE kind = 'action' AND pattern IN ('请', '提交') ORDER BY pattern").all().map((row) => row.id);
  db.prepare('INSERT INTO candidate_log (message_id, rule_score, tier, hits_json, scored_at) VALUES (?, ?, ?, ?, ?)').run(
    messageId,
    0.8,
    'send',
    JSON.stringify(ruleIds.map((id) => ({ id, kind: 'action', pattern: 'x' }))),
    NOW,
  );
  const make = (extra = {}) =>
    createTodo(db, {
      title: '提交报表',
      kind: '上报',
      tier: 'medium',
      confidence: 0.9,
      ruleScore: 0.8,
      fingerprint: 'fp-one',
      fromMessageId: messageId,
      sources: [{ messageId, role: 'origin' }],
      now: NOW,
      ...extra,
    });
  const todo = (id) => db.prepare('SELECT * FROM todos WHERE id = ?').get(id);
  const events = (id) => db.prepare('SELECT action, reason, at FROM todo_events WHERE todo_id = ? ORDER BY id').all(id).map((row) => ({ ...row }));
  const sources = (id) => db.prepare('SELECT message_id AS messageId, role FROM todo_sources WHERE todo_id = ? ORDER BY message_id').all(id).map((row) => ({ ...row }));
  const audits = () => db.prepare('SELECT action, target, detail FROM audit_log ORDER BY id').all();
  const stats = (senderId) => db.prepare('SELECT confirmed, false_alarms AS falseAlarms FROM senders_stats WHERE sender_id = ?').get(senderId) ?? { confirmed: 0, falseAlarms: 0 };
  const rule = (id) => db.prepare('SELECT confirmed, false_alarms AS falseAlarms FROM rules WHERE id = ?').get(id);
  return { db, other, messageId, second, ruleIds, make, todo, events, sources, audits, stats, rule };
}

test('a to-do is made with its sources and its first event; the same message is not a source twice', () => {
  const { db, messageId, second, make, todo, events, sources, audits } = setup();
  const id = make({ dueAt: at(11, 17), dueText: '本周五17:00前', sources: [{ messageId, role: 'origin' }, { messageId, role: 'duplicate' }, { messageId: second, role: 'duplicate' }] });
  assert.ok(Number.isInteger(id) && id > 0);
  const kept = todo(id);
  assert.deepEqual(
    [kept.status, kept.title, kept.kind, kept.tier, kept.confidence, kept.rule_score, kept.due_at, kept.due_text, kept.fingerprint, kept.from_message_id, kept.created_at, kept.updated_at],
    ['pending', '提交报表', '上报', 'medium', 0.9, 0.8, at(11, 17), '本周五17:00前', 'fp-one', messageId, NOW, NOW],
  );
  assert.deepEqual(kept.owner_is_me, 1);
  assert.deepEqual(sources(id), [
    { messageId, role: 'origin' },
    { messageId: second, role: 'duplicate' },
  ]);
  assert.deepEqual(events(id), [{ action: 'made', reason: 'pending', at: NOW }], 'the making remembers the state it was made in');
  // Making one is the workbench's doing, not an act of the owner's: no audit line of its own.
  assert.deepEqual(audits(), []);
  // Defaults: nothing asked for is empty, the tier of a by-hand to-do is the owner's own.
  const bare = make({ title: '一件手工的事', tier: undefined, sources: [], fingerprint: '', fromMessageId: null });
  assert.deepEqual([todo(bare).tier, todo(bare).status, todo(bare).due_at, todo(bare).due_text, todo(bare).priority], ['manual', 'pending', null, '', '中']);
  assert.deepEqual(sources(bare), []);
  assert.throws(() => make({ title: '' }), (err) => err instanceof TodoError);
});

test('confirm, done, cancel and reopen: what each leaves, and that done and cancelled can be undone for thirty days only', () => {
  const { db, make, todo, events, audits } = setup();
  const id = make();
  assert.throws(() => doneTodo(db, 99999, { now: NOW }), (err) => err instanceof TodoError && err.code === 'not found');
  confirmTodo(db, id, { now: NOW + 1000 });
  assert.equal(todo(id).status, 'active');
  assert.throws(() => confirmTodo(db, id, { now: NOW + 2000 }), (err) => err instanceof TodoError && err.code === 'wrong state');
  doneTodo(db, id, { now: NOW + 3000 });
  assert.deepEqual([todo(id).status, todo(id).done_at], ['done', NOW + 3000]);
  assert.throws(() => doneTodo(db, id, { now: NOW + 4000 }), (err) => err.code === 'wrong state');
  // A done one can be reopened, and then it is running again with nothing finished.
  reopenTodo(db, id, { now: NOW + DAY });
  assert.deepEqual([todo(id).status, todo(id).done_at], ['active', null]);
  // A cancelled one too; and one that is merely waiting can be done without being confirmed first.
  cancelTodo(db, id, { now: NOW + DAY + 1000, reason: '不归我' });
  assert.deepEqual([todo(id).status, todo(id).dismissed_reason], ['cancelled', '']);
  reopenTodo(db, id, { now: NOW + 2 * DAY });
  assert.equal(todo(id).status, 'active');
  // Thirty days is the limit, counted from the act, not from when the to-do was made.
  doneTodo(db, id, { now: NOW + 3 * DAY });
  reopenTodo(db, id, { now: NOW + 3 * DAY + 30 * DAY });
  assert.equal(todo(id).status, 'active');
  doneTodo(db, id, { now: NOW + 4 * DAY });
  assert.throws(() => reopenTodo(db, id, { now: NOW + 4 * DAY + 30 * DAY + 1 }), (err) => err instanceof TodoError && err.code === 'too late');
  assert.equal(todo(id).status, 'done', 'a refused reopening changes nothing');
  assert.deepEqual(
    events(id).map((one) => one.action),
    ['made', 'confirmed', 'done', 'reopened', 'cancelled', 'reopened', 'done', 'reopened', 'done'],
  );
  assert.deepEqual(audits().map((one) => one.action), ['todo.confirmed', 'todo.done', 'todo.reopened', 'todo.cancelled', 'todo.reopened', 'todo.done', 'todo.reopened', 'todo.done']);
  // Undoing takes back the last act, and only within thirty days of it.
  const other = make();
  doneTodo(db, other, { now: NOW + 1000 });
  undoTodo(db, other, { now: NOW + 2000 });
  assert.deepEqual([todo(other).status, todo(other).done_at], ['pending', null]);
  assert.equal(events(other).at(-1).action, 'undone');
  assert.throws(() => undoTodo(db, other, { now: NOW + 3000 }), (err) => err.code === 'wrong state', 'nothing left to undo');
  // Undoing a snooze puts it back where it was, awake.
  snoozeTodo(db, other, { until: '1h', now: NOW + 4000 });
  assert.equal(todo(other).status, 'snoozed');
  undoTodo(db, other, { now: NOW + 5000 });
  assert.deepEqual([todo(other).status, todo(other).snooze_until], ['pending', null]);
  // Undoing a confirmation is possible too; undoing an edit is not something that can be offered.
  confirmTodo(db, other, { now: NOW + 6000 });
  undoTodo(db, other, { now: NOW + 7000 });
  assert.equal(todo(other).status, 'pending');
  const third = make();
  doneTodo(db, third, { now: NOW });
  assert.throws(() => undoTodo(db, third, { now: NOW + 31 * DAY }), (err) => err.code === 'too late');
});

test('snooze: an hour, tonight, tomorrow, a time of one\'s own; never into the quiet hours', () => {
  const { db, make, todo } = setup();
  assert.equal(snoozeUntil('1h', NOW), NOW + HOUR);
  assert.equal(snoozeUntil('tonight', NOW), at(9, 20));
  assert.equal(snoozeUntil('tonight', at(9, 20)), at(10, 20), 'past eight in the evening, tonight is tomorrow');
  assert.equal(snoozeUntil('tonight', at(9, 21)), at(10, 20));
  assert.equal(snoozeUntil('tomorrow', NOW), at(10, 9));
  // The quiet hours run from ten at night to half past seven: nothing wakes the owner in them.
  assert.equal(snoozeUntil('1h', at(9, 22, 30)), at(10, 7, 30), 'an hour from half past ten at night is in the quiet hours');
  assert.equal(snoozeUntil('1h', at(10, 3)), at(10, 7, 30), 'and so is one in the small hours');
  assert.equal(snoozeUntil(at(9, 23, 30), NOW), at(10, 7, 30), 'a time of one\'s own in the quiet hours is moved too');
  assert.equal(snoozeUntil('1h', at(9, 21, 30)), at(10, 7, 30), 'half past nine plus an hour is in the quiet hours');
  assert.equal(snoozeUntil(at(9, 21, 59), NOW), at(9, 21, 59), 'a moment outside them is left alone');
  assert.equal(snoozeUntil('1h', at(10, 6, 45)), at(10, 7, 45), 'half past seven is not quiet');
  assert.throws(() => snoozeUntil('whenever', NOW), (err) => err instanceof TodoError);
  const id = make();
  snoozeTodo(db, id, { until: '1h', now: NOW });
  assert.deepEqual([todo(id).status, todo(id).snooze_until], ['snoozed', NOW + HOUR]);
  assert.throws(() => snoozeTodo(db, id, { until: '1h', now: NOW + 1000 }), (err) => err.code === 'wrong state', 'a snoozed one is not snoozed again');
  // Editing is for a title and a due time, and leaves a line.
  editTodo(db, id, { title: '提交安全生产报表', dueAt: at(12, 17), dueText: '本周六17:00前' }, { now: NOW + 2000 });
  assert.deepEqual([todo(id).title, todo(id).due_at, todo(id).due_text, todo(id).updated_at], ['提交安全生产报表', at(12, 17), '本周六17:00前', NOW + 2000]);
  assert.throws(() => editTodo(db, id, { title: '' }, { now: NOW }), (err) => err instanceof TodoError);
});

test('not a to-do: the reason is kept, the sender and the rules that hit it are counted against, and by three of the reasons the fingerprint is never a to-do again', () => {
  const { db, other, make, todo, events, stats, rule, ruleIds, audits } = setup();
  const sender = db.prepare('SELECT sender_id AS id FROM messages WHERE id = (SELECT from_message_id FROM todos WHERE id = ?)');
  const blacklisted = () => db.prepare('SELECT fingerprint, at FROM todo_blacklist ORDER BY at').all().map((row) => row.fingerprint);
  const counted = (id) => {
    const who = sender.get(id).id;
    return [stats(who), ruleIds.map((one) => rule(one))];
  };
  for (const [reason, against] of [
    ['notice', true],
    ['not_mine', true],
    ['unrelated', true],
    ['done', false],
    ['duplicate', false],
  ]) {
    const id = make({ fingerprint: `fp-${reason}` });
    const before = counted(id);
    ignoreTodo(db, id, reason, { now: NOW + 1000 });
    assert.deepEqual([todo(id).status, todo(id).dismissed_reason], ['cancelled', reason]);
    assert.equal(events(id).at(-1).action, 'ignored');
    const after = counted(id);
    assert.deepEqual([after[0].confirmed - before[0].confirmed, after[0].falseAlarms - before[0].falseAlarms], against ? [0, 1] : [1, 0], reason);
    for (const [index, one] of after[1].entries()) {
      assert.deepEqual([one.confirmed - before[1][index].confirmed, one.falseAlarms - before[1][index].falseAlarms], against ? [0, 1] : [1, 0], reason);
    }
    assert.deepEqual(blacklisted().includes(`fp-${reason}`), against, `${reason}: the fingerprint is ${against ? 'never a to-do again' : 'still allowed'}`);
  }
  // Only the three reasons that say the words were no to-do blacklist anything.
  assert.equal(db.prepare('SELECT count(*) AS n FROM todo_blacklist').get().n, 3);
  assert.throws(() => ignoreTodo(db, make(), 'no such reason', { now: NOW }), (err) => err instanceof TodoError);
  // Confirming and finishing count for the sender and the rules, as a false alarm counts against them.
  const good = make();
  const before = counted(good);
  confirmTodo(db, good, { now: NOW + 1000 });
  assert.deepEqual(counted(good)[0].confirmed, before[0].confirmed + 1);
  doneTodo(db, good, { now: NOW + 2000 });
  const after = counted(good);
  assert.equal(after[0].confirmed, before[0].confirmed + 2);
  for (const [index, one] of after[1].entries()) assert.equal(one.confirmed, before[1][index].confirmed + 2);
  assert.equal(audits().filter((one) => one.action === 'todo.ignored').length, 5);
});

test('merging one into another: the source moves, the merged one points at the other', () => {
  const { db, messageId, second, make, todo, sources } = setup();
  const first = make();
  const other = make({ fingerprint: 'fp-two', fromMessageId: second, sources: [{ messageId: second, role: 'origin' }] });
  mergeTodo(db, other, first, { now: NOW + 1000 });
  assert.deepEqual([todo(other).status, todo(other).merged_into], ['merged', first]);
  assert.deepEqual(sources(first), [
    { messageId, role: 'origin' },
    { messageId: second, role: 'origin' },
  ]);
  assert.deepEqual(sources(other), []);
  assert.equal(todo(first).status, 'pending', 'what is merged into is untouched');
  assert.deepEqual(
    db.prepare('SELECT message_id AS id, todo_id AS todoId FROM candidate_log ORDER BY message_id').all().map((row) => [row.id, row.todoId]),
    [
      [messageId, first],
      [second, first],
    ],
    'both messages now point at the one that is left',
  );
  assert.throws(() => mergeTodo(db, first, first, { now: NOW }), (err) => err instanceof TodoError);
  assert.throws(() => mergeTodo(db, first, 99999, { now: NOW }), (err) => err.code === 'not found');
  assert.throws(() => mergeTodo(db, first, other, { now: NOW }), (err) => err.code === 'wrong state', 'nothing merges into a merged one');
});

test('every act of the owner is one line in the audit, with the number of the to-do and no words of it', () => {
  const { db, messageId, make, audits } = setup();
  const id = make({ title: '一句不该进审计的话' });
  confirmTodo(db, id, { now: NOW + 1000 });
  editTodo(db, id, { title: '另一句不该进审计的话', dueAt: at(12, 17) }, { now: NOW + 2000 });
  snoozeTodo(db, id, { until: '1h', now: NOW + 3000 });
  doneTodo(db, id, { now: NOW + 4000 });
  undoTodo(db, id, { now: NOW + 5000 });
  ignoreTodo(db, id, 'notice', { now: NOW + 6000 });
  const lines = audits();
  assert.deepEqual(lines.map((one) => one.action), ['todo.confirmed', 'todo.edited', 'todo.snoozed', 'todo.done', 'todo.undone', 'todo.ignored']);
  for (const line of lines) {
    assert.equal(line.target, String(id));
    assert.ok(!JSON.stringify(line).includes('不该进审计'), 'no words of the to-do in the audit');
  }
  assert.equal(lines.at(-1).detail, 'notice', 'the kind of reason, and nothing else');
  // The to-do that was acted on is still findable by its message.
  assert.equal(db.prepare('SELECT from_message_id FROM todos WHERE id = ?').get(id).from_message_id, messageId);
});

test('an edit that names no wording keeps the wording of the due time; a cancelling is audited without words', () => {
  const { db, make, todo, events, audits } = setup();
  const id = make({ dueAt: at(11, 17), dueText: '本周五17:00前' });
  editTodo(db, id, { title: '提交安全生产报表' }, { now: NOW });
  assert.deepEqual([todo(id).title, todo(id).due_text, todo(id).due_at], ['提交安全生产报表', '本周五17:00前', at(11, 17)]);
  editTodo(db, id, { dueAt: at(12, 17) }, { now: NOW });
  assert.equal(todo(id).due_text, '本周五17:00前', 'a time changed without a wording keeps the wording it had');
  editTodo(db, id, { dueAt: at(12, 17), dueText: '本周六17:00前' }, { now: NOW });
  assert.equal(todo(id).due_text, '本周六17:00前', 'a wording that is given is written');
  editTodo(db, id, { dueAt: null }, { now: NOW });
  assert.deepEqual([todo(id).due_at, todo(id).due_text], [null, ''], 'no due time, no wording');
  cancelTodo(db, id, { now: NOW, reason: '这几个字不该进审计' });
  const line = audits().at(-1);
  assert.deepEqual([line.action, line.detail], ['todo.cancelled', '']);
  assert.equal(events(id).at(-1).reason, '这几个字不该进审计', "the to-do's own history keeps the owner's note");
});

test('undoing a dismissal takes the words off the blacklist and the count off the sender and the rules', () => {
  const { db, make, todo, stats, rule, ruleIds } = setup();
  const first = make();
  const second = make();
  const blacklisted = () => db.prepare('SELECT fingerprint FROM todo_blacklist').all().map((row) => row.fingerprint);
  const sender = db.prepare('SELECT sender_id AS id FROM messages WHERE id = (SELECT from_message_id FROM todos WHERE id = ?)').get(first).id;
  ignoreTodo(db, first, 'notice', { now: NOW + 1000 });
  assert.deepEqual(blacklisted(), ['fp-one']);
  assert.equal(stats(sender).falseAlarms, 1);
  undoTodo(db, first, { now: NOW + 2000 });
  assert.deepEqual(blacklisted(), [], 'the words are allowed again');
  assert.equal(stats(sender).falseAlarms, 0, 'and the false alarm is taken back');
  for (const id of ruleIds) assert.equal(rule(id).falseAlarms, 0, 'and from the rules that hit it');
  // Reopening a dismissed one does the same.
  ignoreTodo(db, first, 'not_mine', { now: NOW + 3000 });
  reopenTodo(db, first, { now: NOW + 4000 });
  assert.deepEqual(blacklisted(), []);
  assert.equal(stats(sender).falseAlarms, 0);
  assert.equal(todo(first).status, 'active');
  // While another to-do with the same words is still dismissed, the words stay blacklisted.
  ignoreTodo(db, first, 'notice', { now: NOW + 5000 });
  ignoreTodo(db, second, 'unrelated', { now: NOW + 6000 });
  undoTodo(db, first, { now: NOW + 7000 });
  assert.deepEqual(blacklisted(), ['fp-one'], 'the other dismissal still stands');
  undoTodo(db, second, { now: NOW + 8000 });
  assert.deepEqual(blacklisted(), []);
});

test('an awakening written before the state was remembered in it still counts as going back to running', () => {
  const { db, make, todo } = setup();
  const id = make({ status: 'active' });
  // A history as the earlier code wrote it: the awakening's reason is empty.
  snoozeTodo(db, id, { until: '1h', now: NOW + 1000 });
  db.prepare("UPDATE todos SET status = 'active', snooze_until = NULL WHERE id = ?").run(id);
  db.prepare("INSERT INTO todo_events (todo_id, action, reason, at) VALUES (?, 'awakened', '', ?)").run(id, NOW + 2000);
  doneTodo(db, id, { now: NOW + 3000 });
  undoTodo(db, id, { now: NOW + 4000 });
  assert.equal(todo(id).status, 'active', 'and not an empty string, which is no state the table allows');
});

test('undoing takes a to-do made by hand back to running, where it was made', () => {
  const { db, make, todo } = setup();
  const mine = make({ status: 'active', tier: 'manual', title: '写一件自己的事' });
  doneTodo(db, mine, { now: NOW + 1000 });
  undoTodo(db, mine, { now: NOW + 2000 });
  assert.equal(todo(mine).status, 'active', 'it was running from the start, and never waited to be confirmed');
});

