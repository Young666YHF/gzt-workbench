import assert from 'node:assert/strict';
import { test } from 'node:test';

import { askCorpus, FIXED_NOW, OWNER } from '../fixtures/ask-corpus.mjs';
import { migrated } from '../helpers.js';
import { writeCorpus } from '../helpers/corpus.js';
import { spaceCjk } from '../../src/db/fts.js';
import { boardStats } from '../../src/server/read/board.js';
import { searchMessages } from '../../src/server/read/search.js';

/**
 * The made-up corpus of the asking page, as `test/helpers/corpus.js` writes it: everything it names is in the database,
 * the index finds what the lookups are to find, and the to-dos are as the corpus says they are.
 */

const channelOf = (corpus, message) => message.channel ?? corpus.conversations.find((one) => one.key === message.conv).channel;
/** A phrase of a message's own words, as the index keeps them: its first four Chinese characters. */
const openingOf = (text) => spaceCjk(text).split(' ').slice(0, 4).join(' ');

test('writeCorpus writes every message on its channel, with its sender and its kind', (t) => {
  const db = migrated();
  const { corpus, idOf, conversationOf } = writeCorpus(db);
  t.after(() => db.close());
  const counted = db.prepare('SELECT channel, count(*) AS n FROM messages GROUP BY channel').all();
  const byChannel = Object.fromEntries(counted.map((row) => [row.channel, Number(row.n)]));
  const wanted = {};
  for (const message of corpus.messages) {
    const channel = channelOf(corpus, message);
    wanted[channel] = (wanted[channel] ?? 0) + 1;
    assert.equal(typeof idOf.get(message.key), 'number', `${message.key} has an id`);
    if (message.conv !== undefined) assert.equal(typeof conversationOf.get(message.conv), 'number', `${message.conv} has a conversation`);
  }
  assert.deepEqual(byChannel, wanted);
  assert.equal(corpus.messages.length, Object.values(wanted).reduce((sum, one) => sum + one, 0));

  const rowOf = (key) => db.prepare('SELECT m.channel, m.type, m.is_self, m.sent_at, m.text, c.title, c.type AS conv_type FROM messages m JOIN conversations c ON c.id = m.conv_id WHERE m.id = ?').get(idOf.get(key));
  // A notice of the system and a message taken back are of their kinds, and written by nobody.
  assert.equal(rowOf('S01').type, 'system');
  assert.equal(rowOf('R01').type, 'revoked');
  assert.equal(rowOf('S01').is_self, 0);
  // The owner's own words say so, on each channel and in mail.
  for (const key of ['L02', 'Q11', 'M06']) assert.equal(rowOf(key).is_self, 1, key);
  assert.equal(rowOf('L01').is_self, 0);
  assert.equal(rowOf('L01').channel, 'wecom');
  assert.equal(rowOf('Q10').channel, 'qmx');
  assert.equal(rowOf('M01').channel, 'mail');
  // Each is where the corpus says, in the conversation the corpus names, and says what it says.
  for (const message of corpus.messages) {
    const row = rowOf(message.key);
    assert.equal(Number(row.sent_at), message.at, message.key);
    assert.equal(row.text, message.text, message.key);
    const conversation = corpus.conversations.find((one) => one.key === message.conv);
    if (conversation !== undefined) assert.equal(row.title, conversation.title, message.key);
  }
  // A mail is in a conversation with its sender.
  assert.equal(rowOf('M01').title, '集团财务部');
  assert.equal(rowOf('M01').conv_type, 'single');
});

test('writeCorpus names the people of the corpus on their channel, and the owner as the owner', (t) => {
  const db = migrated();
  const written = writeCorpus(db);
  t.after(() => db.close());
  for (const person of written.corpus.people) {
    const row = db.prepare('SELECT name, dept, is_self FROM people WHERE channel = ? AND name = ?').get(person.channel, person.name);
    assert.deepEqual({ ...row }, { name: person.name, dept: person.dept, is_self: person.self ? 1 : 0 }, person.name);
  }
  // A single chat is with the person it is with.
  const lin = db.prepare("SELECT p.name FROM conversations c JOIN people p ON p.id = c.peer_id WHERE c.channel = 'wecom' AND c.type = 'single' AND c.title = ?").get('林远');
  assert.equal(lin.name, '林远');
});

test('the index finds every message by its own opening words, and a file by its name', (t) => {
  const db = migrated();
  const { corpus, idOf } = writeCorpus(db);
  t.after(() => db.close());
  const found = (words) => new Set(searchMessages(db, { q: words, limit: 100, noNotices: 1 }).items.map((one) => one.message.id));
  for (const message of corpus.messages) {
    if (message.type !== 'text' || message.text.length < 4) continue;
    const words = message.channel === 'mail' ? message.subject : message.text;
    assert.ok(found(openingOf(words)).has(idOf.get(message.key)), `${message.key} is found by ${openingOf(words)}`);
  }
  // The name of a file is looked for too, in chat and in mail.
  assert.ok(found('网络隐患排查表').has(idOf.get('P03')));
  assert.ok(found('上月报表数据').has(idOf.get('M04')));
  // The one with the attachment says so.
  assert.deepEqual(db.prepare('SELECT filename FROM attachments WHERE message_id = ?').all(idOf.get('P03')).map((row) => row.filename), ['网络隐患排查表.xlsx']);
});

test('every message a lookup is to find is found by the words of its question that it shares', (t) => {
  const db = migrated();
  const { corpus, idOf } = writeCorpus(db);
  t.after(() => db.close());
  // What the planning of a lookup would make of each question: words that are in the question and in the message.
  const wordsOf = {
    L01: '巡检记录',
    L02: '安全 工作 例会',
    L03: '隐患 排查表',
    L04: '值班表',
    L05: '决算',
    L06: '这一版',
    L08: '周报 共享目录',
    L09: '整改',
    L10: '食堂改造',
    L11: '整改 反馈',
    L12: '食堂改造',
    L13: '考勤汇总',
    L14: '停电检修',
    L15: '经营分析',
    L16: '培训',
    L17: '整改报告',
    L19: '办公网络',
    L20: '年度考核',
  };
  for (const lookup of corpus.lookups) {
    // Nothing is to be found of what is not there, and nothing is cited of a day outside the time the page narrowed it to.
    if (lookup.notFound === true || lookup.outside === true) continue;
    const words = wordsOf[lookup.key];
    const found = searchMessages(db, { q: words, limit: 100, sort: 'rank', noNotices: 1, ...(lookup.channel === undefined ? {} : { channel: lookup.channel }) });
    const ids = new Set(found.items.map((one) => one.message.id));
    for (const key of lookup.mustFind ?? []) assert.ok(ids.has(idOf.get(key)), `${lookup.key}: ${key} is found by ${words}`);
    for (const one of lookup.mustFindAny ?? []) assert.ok(one.some((key) => ids.has(idOf.get(key))), `${lookup.key}: one of ${one.join(', ')} is found by ${words}`);
  }
  // Nothing is to be found of the year's party.
  assert.equal(searchMessages(db, { q: '年会', limit: 100 }).total, 0);
  // Of one message the name of its file says everything, and of one mail its subject alone: their words say nothing.
  const file = db.prepare('SELECT m.text FROM messages m WHERE m.id = ?').get(idOf.get('P18'));
  assert.equal(file.text, '');
  const only = searchMessages(db, { q: '第四季度考勤汇总', limit: 100 }).items.map((one) => one.message.id);
  assert.deepEqual(only, [idOf.get('P18')]);
  const mail = db.prepare('SELECT m.text, json_extract(m.meta_json, \'$.subject\') AS subject FROM messages m WHERE m.id = ?').get(idOf.get('M09'));
  assert.match(mail.subject, /停电检修/u);
  assert.doesNotMatch(mail.text, /停电/u);
});

test('the noise of an office is in the corpus, as the lookups are up against', (t) => {
  const db = migrated();
  const { corpus } = writeCorpus(db);
  t.after(() => db.close());
  const byKey = new Map(corpus.messages.map((one) => [one.key, one]));
  // After whatever was asked of a group, five to ten one-word acknowledgements follow within a quarter of an hour.
  for (const [key, message] of byKey) {
    if (!/^[A-Z]+\d+a\d+$/u.test(key)) continue;
    const asked = byKey.get(key.replace(/a\d+$/u, ''));
    assert.ok(message.at > asked.at && message.at < asked.at + 15 * 60_000, key);
  }
  // More than forty messages in the last twenty-eight hours, the newest of them minutes before now.
  const late = corpus.messages.filter((one) => one.at >= corpus.now - 28 * 3_600_000);
  assert.ok(late.length >= 40, `${late.length} messages of the last twenty-eight hours`);
  // A group whose name is searched by, with sixty messages; a person whose name holds another's, with his own words.
  const safety = corpus.messages.filter((one) => one.conv === 'safety');
  assert.equal(safety.length, 60);
  assert.equal(corpus.conversations.find((one) => one.key === 'safety').title, '安全生产整改群');
  assert.ok(corpus.messages.filter((one) => one.from === '林远山').length >= 36);
  // Two long mails whose answer is past their first thousand characters.
  for (const [key, words] of [['M10', '自动断开'], ['M11', '前反馈至各部门']]) {
    const text = byKey.get(key).text;
    assert.ok(text.length > 2000, `${key} is ${text.length} long`);
    assert.ok(text.indexOf(words) > 1000, `${key}: its answer is at ${text.indexOf(words)}`);
  }
  // A week with sixty messages and not one to-do made or finished in it.
  const empty = corpus.summaries.find((one) => one.key === 'S4');
  const between = (at) => at >= new Date(`${empty.since}T00:00:00`).getTime() && at < new Date(`${empty.until}T00:00:00`).getTime() + 86_400_000;
  assert.equal(corpus.messages.filter((one) => between(one.at)).length, 60);
  assert.equal(corpus.todos.filter((one) => between(one.made) || (one.done !== undefined && between(one.done))).length, 0);
  // The name of a conversation is in the index too, as the sync writes it: the page search finds a group by its name.
  assert.equal(searchMessages(db, { q: '安全生产整改群', limit: 100 }).total, 60);
  // A name is looked for in what was said, in the sender, and in the name of the conversation: the index holds all three, as the sync writes them.
  const places = db.prepare("SELECT count(*) AS n FROM messages m JOIN conversations c ON c.id = m.conv_id WHERE m.text LIKE '%林远%' OR m.sender_name LIKE '%林远%' OR c.title LIKE '%林远%' OR json_extract(m.meta_json, '$.subject') LIKE '%林远%'").get().n;
  assert.ok(places > 100);
  assert.equal(searchMessages(db, { q: '林远', limit: 100 }).total, places);
  // Only the words: a search of the page finds the name in all seven places, among them the sender's.
  assert.ok(searchMessages(db, { q: '林远', limit: 5 }).items.length === 5);
});

test('the to-dos are made, confirmed, finished and given as the corpus says', (t) => {
  const db = migrated();
  const { corpus, todoOf, idOf } = writeCorpus(db);
  t.after(() => db.close());
  const rowOf = (key) => db.prepare('SELECT status, title, assignee, owner_is_me AS ownerIsMe, due_at AS dueAt, due_text AS dueText, from_message_id AS fromMessageId, evidence_at AS evidenceAt FROM todos WHERE id = ?').get(todoOf.get(key));
  // Open and confirmed.
  const t01 = rowOf('T01');
  assert.equal(t01.status, 'active');
  assert.equal(t01.assignee, '');
  assert.equal(t01.ownerIsMe, 1);
  assert.equal(t01.fromMessageId, idOf.get('L01'));
  // Waiting for the owner's yes: made, never confirmed.
  assert.equal(rowOf('T10').status, 'pending');
  // Finished.
  assert.equal(rowOf('T04').status, 'done');
  assert.equal(db.prepare("SELECT at FROM todo_events WHERE todo_id = ? AND action = 'done'").get(todoOf.get('T04')).at, corpus.todos.find((one) => one.key === 'T04').done);
  // Given out: named, the owner's to keep track of, and with what the other side said.
  const t11 = rowOf('T11');
  assert.equal(t11.assignee, '周编造');
  assert.equal(t11.ownerIsMe, 0);
  assert.equal(t11.status, 'active');
  assert.equal(t11.evidenceAt, corpus.todos.find((one) => one.key === 'T11').answer.at);
  const said = db.prepare("SELECT reason, at, message_id FROM todo_events WHERE todo_id = ? AND action = 'evidence'").get(todoOf.get('T11'));
  assert.equal(said.reason, '对方说已完成');
  assert.equal(said.message_id, idOf.get('Z03'));
  // Given out by hand: no message, and a name.
  const t12 = rowOf('T12');
  assert.equal(t12.assignee, '陈编造');
  assert.equal(t12.fromMessageId, null);
  assert.equal(t12.evidenceAt, null);
  // The moment of every act is the moment the corpus gives.
  for (const todo of corpus.todos) {
    const id = todoOf.get(todo.key);
    const events = db.prepare('SELECT action, at FROM todo_events WHERE todo_id = ? ORDER BY id').all(id);
    const wanted = [['made', todo.made], ...(todo.confirmed === undefined ? [] : [['confirmed', todo.confirmed]]), ...(todo.answer === undefined ? [] : [['evidence', todo.answer.at]]), ...(todo.done === undefined ? [] : [['done', todo.done]])];
    assert.deepEqual(events.map((one) => [one.action, Number(one.at)]), wanted, todo.key);
  }
});

test('what the board counts of the corpus is what the corpus says, for the fixed Thursday', (t) => {
  const db = migrated();
  const { corpus } = writeCorpus(db);
  t.after(() => db.close());
  assert.equal(corpus.now, FIXED_NOW);
  const stats = boardStats(db, { now: FIXED_NOW });
  // This week, from Monday to the fixed moment: four finished, eight made.
  const days = stats.days.filter((one) => one.day >= '2026-12-14');
  assert.equal(days.reduce((sum, one) => sum + one.done, 0), 4);
  assert.equal(days.reduce((sum, one) => sum + one.created, 0), 8);
  // What is open of the owner's own: seven, one overdue for four to seven days (T09) and one for one to three days (T08, due Monday at five).
  assert.deepEqual(stats.openAges.map((one) => [one.bucket, one.count]), [['over14', 0], ['8to14', 0], ['4to7', 1], ['1to3', 1], ['notDue', 4], ['noDue', 1]]);
  // Work given out that is open: two (T11 with an answer, T12 without); one of it due and unanswered.
  assert.deepEqual([stats.given.open, stats.given.dueWithoutWord], [2, 1]);
});

test('writeCorpus refuses a database that already holds the corpus', (t) => {
  const db = migrated();
  t.after(() => db.close());
  writeCorpus(db);
  assert.throws(() => writeCorpus(db), /already/);
});

test('the corpus of a fixed moment is the same every time it is made', () => {
  assert.deepEqual(askCorpus(), askCorpus());
  assert.equal(askCorpus().now, FIXED_NOW);
  assert.equal(OWNER, '徐编造');
});
