import test from 'node:test';
import assert from 'node:assert/strict';
import { attachAsDuplicate, bigrams, findTwin, normalize, similarity } from '../../src/todo/merge.js';
import { createTodo } from '../../src/todo/store.js';
import { migrated } from '../helpers.js';
import { makeSeeder } from '../helpers/seed.js';

/**
 * One thing sent on two channels is one to-do (the spec's 8.3, and the design's sixteenth section, item 16):
 * the fingerprint of the words, or titles that say the same, or the same file under another day's name,
 * within forty-eight hours each way.
 */

const NOW = new Date(2026, 11, 9, 10, 0).getTime();
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function setup() {
  const db = migrated();
  const seed = makeSeeder(db);
  seed.person('Owner', { self: true });
  const other = seed.person('Colleague');
  const chat = seed.conversation({ title: 'Work', type: 'group' });
  const message = (text, at = NOW - HOUR, attachments = []) => seed.message(chat, { text, from: other, at, attachments });
  const make = (messageId, fields = {}) => createTodo(db, { title: '提交安全生产报表', fingerprint: 'fp-one', fromMessageId: messageId, sources: [{ messageId, role: 'origin' }], now: NOW, ...fields });
  const sources = (id) => db.prepare('SELECT message_id AS messageId, role FROM todo_sources WHERE todo_id = ? ORDER BY message_id').all(id).map((row) => ({ ...row }));
  const todo = (id) => db.prepare('SELECT due_at AS dueAt, due_text AS dueText, title, status FROM todos WHERE id = ?').get(id);
  const events = (id) => db.prepare('SELECT action FROM todo_events WHERE todo_id = ? ORDER BY id').all(id).map((row) => row.action);
  return { db, message, make, sources, todo, events };
}

test('the same words sent on two channels are one to-do with two sources', () => {
  const { db, message, make, sources, todo, events } = setup();
  const first = message('请于本周五17:00前提交安全生产报表');
  const second = message('请于本周五 17:00 前，提交安全生产报表！', NOW - 2 * HOUR);
  db.prepare('INSERT INTO candidate_log (message_id, rule_score, tier, hits_json, scored_at) VALUES (?, ?, ?, ?, ?)').run(second, 0.8, 'send', '[]', NOW);
  const id = make(first);
  const twin = findTwin(db, { fingerprint: 'fp-one', title: '提交安全生产报表', at: NOW - 2 * HOUR });
  assert.equal(twin, id);
  attachAsDuplicate(db, id, { messageId: second, dueAt: null, dueText: '', now: NOW });
  assert.deepEqual(sources(id), [
    { messageId: first, role: 'origin' },
    { messageId: second, role: 'duplicate' },
  ]);
  assert.deepEqual(events(id), ['made', 'duplicate']);
  assert.equal(db.prepare('SELECT todo_id AS id FROM candidate_log WHERE message_id = ?').get(second).id, id);
  // Attaching the same message again changes nothing.
  attachAsDuplicate(db, id, { messageId: second, dueAt: null, dueText: '', now: NOW });
  assert.equal(sources(id).length, 2);
  // Another fingerprint, and no other likeness, is another to-do.
  assert.equal(findTwin(db, { fingerprint: 'fp-other', title: '一个完全不相干的标题', at: NOW }), null);
  assert.equal(todo(id).status, 'pending');
});

test('titles that say the same in other words are one; others are not', () => {
  const { db, message, make } = setup();
  const id = make(message('请于本周五17:00前提交安全生产报表'));
  assert.equal(normalize(' 请于本周五17:00前，提交报表！ '), '请于本周五1700前提交报表');
  assert.deepEqual([...bigrams('报表')], ['报表']);
  assert.deepEqual([...bigrams('报')], ['报']);
  assert.equal(similarity('提交安全生产报表', '提交安全生产报表'), 1);
  assert.ok(similarity('提交安全生产报表', '请提交安全生产报表') >= 0.7);
  assert.ok(similarity('提交安全生产报表', '提交12月安全生产报表') >= 0.7);
  assert.ok(similarity('提交安全生产报表', '参加安全生产会议') < 0.7);
  assert.equal(similarity('', '提交安全生产报表'), 0);
  assert.equal(similarity('', ''), 0);
  // A to-do whose title is nearly the same is the same thing, though its fingerprint is another.
  assert.equal(findTwin(db, { fingerprint: 'fp-other', title: '请提交安全生产报表', at: NOW }), id);
  assert.equal(findTwin(db, { fingerprint: 'fp-other', title: '参加安全生产会议', at: NOW }), null);
  // No title of its own is no likeness at all.
  assert.equal(findTwin(db, { fingerprint: 'fp-other', title: '', at: NOW }), null);
  // A finished one is not a twin: the thing starts again.
  db.prepare("UPDATE todos SET status = 'done' WHERE id = ?").run(id);
  assert.equal(findTwin(db, { fingerprint: 'fp-one', title: '提交安全生产报表', at: NOW }), null);
});

test('a file of another day is the same file; the window is forty-eight hours each way', () => {
  const { db, message, make } = setup();
  const first = message('请查收报表', NOW - 40 * HOUR, [{ kind: 'file', name: '安全生产报表2026-12-08.xlsx', size: 12000 }]);
  const id = make(first, { fingerprint: 'fp-file' });
  const sameFile = { filename: '安全生产报表2026-12-09.xlsx', size: 12000 };
  assert.equal(findTwin(db, { fingerprint: 'fp-other', title: '', at: NOW, attachment: sameFile }), id, 'the date in a file name is not the file');
  assert.equal(findTwin(db, { fingerprint: 'fp-other', title: '', at: NOW, attachment: { filename: '安全生产报表_v3.xlsx', size: 12000 } }), id, 'nor is a version');
  assert.equal(findTwin(db, { fingerprint: 'fp-other', title: '', at: NOW, attachment: { filename: '安全生产报表2026-12-09.xlsx', size: 12001 } }), null, 'another size is another file');
  assert.equal(findTwin(db, { fingerprint: 'fp-other', title: '', at: NOW, attachment: { filename: '别的报表2026-12-09.xlsx', size: 12000 } }), null, 'another name is another file');
  // Forty-eight hours each way, measured from the message the to-do came from.
  assert.equal(findTwin(db, { fingerprint: 'fp-file', title: '', at: NOW }), id, 'forty hours is inside');
  assert.equal(findTwin(db, { fingerprint: 'fp-file', title: '', at: NOW + 8 * HOUR + 1 }), null, 'the message is more than forty-eight hours behind');
  assert.equal(findTwin(db, { fingerprint: 'fp-file', title: '', at: NOW - 88 * HOUR - 1 }), null, 'and more than forty-eight hours ahead');
  assert.equal(findTwin(db, { fingerprint: 'fp-file', title: '', at: NOW - 88 * HOUR }), id, 'exactly forty-eight is inside');
});

test('two things with titles that are nearly the same are not one thing when the sentences they rest on differ', () => {
  const { db, message, make } = setup();
  const id = make(message('请于本周五17:00前提交安全生产报表'), { basis: '请于本周五17:00前提交安全生产报表' });
  // The titles alone are 0.71 alike - a monthly report and a plain report share most of their pairs of characters.
  assert.ok(similarity('提交安全生产报表', '提交安全生产月报') >= 0.7);
  const other = { fingerprint: 'fp-month', title: '提交安全生产月报', basis: '请于月底前提交安全生产月报', at: NOW };
  assert.equal(findTwin(db, other), null, 'the sentences they rest on say they are two things');
  // The same sentence under another title is still the same thing.
  assert.equal(findTwin(db, { fingerprint: 'fp-again', title: '交安全生产报表', basis: '请于本周五17:00前提交安全生产报表', at: NOW }), id);
  // With no sentence on either side the titles decide, as before.
  assert.equal(findTwin(db, { fingerprint: 'fp-none', title: '提交安全生产月报', at: NOW }), id);
});

test('nearly the same words are two things when a number differs, or when they are due half a day apart', () => {
  const { db, message, make } = setup();
  const first = make(message('请于本周五17:00前提交第 1 号报表'), { title: '请于本周五17:00前提交第 1 号报表', dueAt: NOW + 2 * HOUR });
  // The first report and the second differ by one character, and are not one thing.
  assert.equal(findTwin(db, { fingerprint: 'fp-2', title: '请于本周五17:00前提交第 2 号报表', at: NOW }), null);
  assert.equal(findTwin(db, { fingerprint: 'fp-again', title: '请于本周五 17:00 前提交第 1 号报表', at: NOW }), first, 'the same number, with other spacing, is the same thing');
  // Due half a day apart: not one thing, though the words are alike.
  assert.equal(findTwin(db, { fingerprint: 'fp-late', title: '请于周五17:00前提交第 1 号报表', at: NOW, dueAt: NOW + 2 * DAY }), null);
  assert.equal(findTwin(db, { fingerprint: 'fp-soon', title: '请于周五17:00前提交第 1 号报表', at: NOW, dueAt: NOW + 3 * HOUR }), first);
  // The very words are one thing, whatever was made of their time.
  assert.equal(findTwin(db, { fingerprint: 'fp-one', title: '', at: NOW, dueAt: NOW + 5 * DAY }), first);
});

test('a clearer due time is taken over', () => {
  const { db, message, make, todo, events } = setup();
  const first = message('请于本周五前提交安全生产报表');
  const second = message('请于本周五17:00前提交安全生产报表');
  const id = make(first, { dueAt: new Date(2026, 11, 11, 17, 30).getTime(), dueText: '本周五' });
  const explicit = new Date(2026, 11, 11, 15, 0).getTime();
  attachAsDuplicate(db, id, { messageId: second, dueAt: explicit, dueText: '本周五17:00前', now: NOW });
  assert.deepEqual([todo(id).dueAt, todo(id).dueText], [explicit, '本周五17:00前'], 'a time of day is clearer than the end of a day');
  // A vaguer one does not push it out again.
  const third = message('请于本周五前提交安全生产报表');
  attachAsDuplicate(db, id, { messageId: third, dueAt: new Date(2026, 11, 11, 17, 30).getTime(), dueText: '本周五', now: NOW });
  assert.deepEqual([todo(id).dueAt, todo(id).dueText], [explicit, '本周五17:00前']);
  assert.deepEqual(events(id), ['made', 'duplicate', 'due_updated', 'duplicate']);
  // One that had none takes what comes.
  const fourth = message('请于明天17:00前提交安全生产报表');
  const bare = make(message('请于本周五前提交安全生产报表'), { fingerprint: 'fp-bare' });
  const tomorrow = new Date(2026, 11, 10, 17, 0).getTime();
  attachAsDuplicate(db, bare, { messageId: fourth, dueAt: tomorrow, dueText: '明天17:00前', now: NOW });
  assert.deepEqual([todo(bare).dueAt, todo(bare).dueText], [tomorrow, '明天17:00前']);
  // And nothing is not clearer than something.
  attachAsDuplicate(db, bare, { messageId: message('请于本周五前提交安全生产报表'), dueAt: null, dueText: '', now: NOW });
  assert.deepEqual([todo(bare).dueAt, todo(bare).dueText], [tomorrow, '明天17:00前']);
});
