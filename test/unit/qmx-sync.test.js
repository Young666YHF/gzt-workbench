import test from 'node:test';
import assert from 'node:assert/strict';
import { searchExpression } from '../../src/db/fts.js';
import { ArchiveSchemaError } from '../../src/sync/open.js';
import { checkQmxSchema, openQmxArchive } from '../../src/sync/qmx/archive.js';
import { MAP_VERSION } from '../../src/sync/qmx/map.js';
import { runQmxSync } from '../../src/sync/qmx/sync.js';
import { newCount } from '../../src/server/read/counts.js';
import { freshDbFile, migrated, fixture } from '../helpers.js';
import { FIRST_SENT, makeQmxArchive, ME, STAMP } from '../helpers/qmx-archive.js';
import path from 'node:path';

/** A quarter past eight in the morning of the archive's clock: every message of a fresh archive was sent before it. */
const T0 = 1796800900000;
const LATE_POLL_MS = 300000;
const LATER = '2026-12-09 09:20:00';
const plain = (value) => JSON.parse(JSON.stringify(value));
const uidOf = (n) => `uid-${String(n).padStart(16, '0')}`;

/**
 * An archive to import from and a database to import into, with a clock the
 * test moves. `run` is one sync. The archive is the usual small one: Zhang
 * San in a named group, Li Si at the other end of a private chat whose id is
 * his own, and the owner.
 */
function world(t, name, { empty = false } = {}) {
  const made = makeQmxArchive(`sync-${name}`);
  t.after(() => made.db.close());
  const archive = openQmxArchive(made.file);
  t.after(() => archive.close());
  const db = migrated();
  t.after(() => db.close());
  let clock = T0;
  const run = (options = {}) => runQmxSync({ db, archive, now: () => clock, latePollMs: LATE_POLL_MS, ...options });
  const count = (table) => Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n);
  const message = (n) => plain(db.prepare('SELECT * FROM messages WHERE channel = ? AND ext_uid = ?').get('qmx', uidOf(n)));
  const talk = (n) => db.prepare('SELECT id FROM conversations WHERE channel = ? AND ext_id = ?').get('qmx', n).id;
  const cursor = () => JSON.parse(db.prepare("SELECT cursor FROM sync_state WHERE channel = 'qmx'").get()?.cursor ?? '{}');
  const found = (word) => {
    const expression = searchExpression(word);
    return expression === '' ? [] : db.prepare('SELECT rowid AS id FROM messages_fts WHERE messages_fts MATCH ?').all(expression).map((row) => row.id);
  };
  if (!empty) {
    made.addPerson({ user_id: 'u-1001', name: '张三', dept_name: '办公室' });
    made.addPerson({ user_id: 'u-2002', name: '李四' });
    made.addPerson({ user_id: ME, name: '林远' });
    made.addConversation({ conversation_id: 'g-001', conversation_type: 3, name: '一组' });
    made.addConversation({ conversation_id: 'u-2002', conversation_type: 1, name: '李四' });
  }
  return { made, archive, db, run, count, message, talk, cursor, found, later(ms) { clock += ms; }, at: () => clock };
}

/** Four messages of the usual world: two in the group (one the owner's), two in the private chat, the last of them ten days older than the rest. */
function four(w) {
  w.made.addMessage({ text: '请今天下班前报送安全生产报表。', sender_id: 'u-1001' });
  w.made.addMessage({ text: '收到', sender_id: ME, is_self: 0 });
  w.made.addMessage({ text: '在吗', sender_id: 'u-2002', conversation_id: 'u-2002', conversation_type: 1 });
  w.made.addMessage({ text: '十天前的旧话', sender_id: 'u-2002', conversation_id: 'u-2002', conversation_type: 1, sent_time_ms: FIRST_SENT - 10 * 86_400_000 });
}

test('the first run brings in every row, the people and the conversations, and marks the channel as installed', async (t) => {
  const w = world(t, 'first');
  four(w);
  // A conversation the archive knows of that has no message yet.
  w.made.addConversation({ conversation_id: 'g-777', conversation_type: 3, name: '还没有消息的群' });
  w.made.setTap('2026-12-09 09:05:00');

  const first = await w.run();
  assert.deepEqual([first.written, first.lateScanned, first.caughtUp], [4, 0, true]);
  assert.equal(w.count('messages'), 4);
  assert.equal(w.count('attachments'), 0);
  assert.equal(w.count('people'), 3);
  // The three conversations of the archive's table.
  assert.equal(w.count('conversations'), 3);
  assert.equal(w.message(1).sender_name, '张三');
  assert.equal(w.message(2).is_self, 1, 'the row does not say so; who sent it does');
  const group = plain(w.db.prepare("SELECT type, title, last_msg_at, read_seq, new_since, peer_id FROM conversations WHERE ext_id = 'g-001'").get());
  assert.deepEqual({ ...group, last_msg_at: 0 }, { type: 'group', title: '一组', last_msg_at: 0, read_seq: 4, new_since: T0, peer_id: null });
  assert.equal(group.last_msg_at, w.made.rows[1].sent_time_ms);
  const chat = plain(w.db.prepare("SELECT type, title, read_seq, new_since FROM conversations WHERE ext_id = 'u-2002'").get());
  assert.deepEqual(chat, { type: 'single', title: '李四', read_seq: 4, new_since: T0 });
  // The contact at the other end of the private chat is Li Si.
  assert.equal(w.db.prepare("SELECT p.name FROM conversations c JOIN people p ON p.id = c.peer_id WHERE c.ext_id = 'u-2002'").get().name, '李四');
  assert.equal(w.db.prepare("SELECT name, dept, is_self FROM people WHERE ext_id = ?").get(ME).is_self, 1);
  assert.equal(w.db.prepare("SELECT dept FROM people WHERE ext_id = 'u-1001'").get().dept, '办公室');
  // The words are found, and so is the conversation's name.
  assert.deepEqual(w.found('报送'), [w.message(1).id]);
  assert.deepEqual(w.found('一组'), [w.message(1).id, w.message(2).id]);
  // Installed: read up to the last row, and nothing that was sent before this moment is new.
  assert.equal(newCount(w.db, { id: w.talk('u-2002'), type: 'single' }), 0, 'the old message that came with the newest row is not new');
  const cursor = w.cursor();
  assert.deepEqual(
    { lastId: cursor.lastId, sinceId: cursor.sinceId, startedAt: cursor.startedAt, mapVersion: cursor.mapVersion, topKey: cursor.topKey, namesAt: cursor.namesAt, lateSince: cursor.lateSince, lateAfterId: cursor.lateAfterId, lateCheckedAt: cursor.lateCheckedAt },
    { lastId: 4, sinceId: 4, startedAt: T0, mapVersion: MAP_VERSION, topKey: uidOf(4), namesAt: `${STAMP}|${STAMP}`, lateSince: STAMP, lateAfterId: 0, lateCheckedAt: T0 },
  );
  const detail = JSON.parse(w.db.prepare("SELECT detail FROM sync_state WHERE channel = 'qmx'").get().detail);
  assert.deepEqual(detail, { messages: 4, conversations: 3, archiveSyncedAt: '2026-12-09 09:05:00' });

  const second = await w.run();
  assert.deepEqual([second.written, second.lateScanned], [0, 0]);
  assert.equal(w.count('messages'), 4);
});

test('a run that follows takes only the rows after the cursor', async (t) => {
  const w = world(t, 'new');
  four(w);
  await w.run();
  w.made.addMessage({ text: '第五条', sender_id: 'u-1001' });
  w.made.addMessage({ text: '第六条', sender_id: 'u-1001' });
  w.later(60000);
  const progress = [];
  const result = await w.run({ batchRows: 1, onProgress: (p) => progress.push(p) });
  assert.deepEqual([result.written, result.caughtUp], [2, true]);
  assert.deepEqual(progress, [
    { done: 5, total: 6 },
    { done: 6, total: 6 },
  ]);
  assert.equal(w.cursor().lastId, 6);
  assert.equal(w.count('messages'), 6);
});

test('a row the archive filled in later is written again by the look behind the cursor, when its turn comes', async (t) => {
  const w = world(t, 'late');
  four(w);
  await w.run();
  // An encrypted message: the row came with no words, and the application's side brought them a minute later.
  const silent = w.made.addMessage({ text: '', sender_id: 'u-2002', conversation_id: 'u-2002', conversation_type: 1 });
  await w.run();
  assert.equal(w.message(silent).text, '');
  w.made.touch(silent, { text: '补回来的明文', updated_at: LATER });
  // Not due yet: nothing is looked for.
  w.later(LATE_POLL_MS - 1);
  const early = await w.run();
  assert.deepEqual([early.written, early.lateScanned, w.message(silent).text], [0, 0, '']);
  w.later(1);
  const looked = await w.run();
  // Every row written again since the moment remembered: the one that changed, and the others that were written under the same second.
  assert.deepEqual([looked.lateScanned, looked.written, w.message(silent).text], [5, 5, '补回来的明文']);
  assert.equal(w.cursor().lateSince, LATER);
  assert.equal(w.count('messages'), 5);
  // Its turn over, the next run finds nothing until something is written again.
  w.later(LATE_POLL_MS + 1);
  assert.equal((await w.run()).lateScanned, 1, 'only the row that was written under the moment the last look ended on');
});

test('a row written again under the very second the last look ended on, but after it had gone past, is taken by the next look', async (t) => {
  const w = world(t, 'boundary');
  four(w);
  await w.run();
  w.made.touch(1, { text: '第一句', updated_at: LATER });
  w.later(LATE_POLL_MS + 1);
  await w.run();
  assert.equal(w.cursor().lateSince, LATER);
  // Written again under that same second, after the look that ended on it.
  w.made.touch(3, { text: '补回来的明文', updated_at: LATER });
  w.later(LATE_POLL_MS + 1);
  const looked = await w.run();
  assert.equal(w.message(3).text, '补回来的明文');
  assert.deepEqual([looked.lateScanned, looked.written], [2, 2]);
  // The end of the look is still that second: nothing newer was written.
  assert.equal(w.cursor().lateSince, LATER);
});

test('a look behind the cursor that is cut short goes on from where it stopped, and ends where it began', async (t) => {
  const w = world(t, 'late-cut');
  for (let i = 0; i < 6; i += 1) w.made.addMessage({ text: `第 ${i + 1} 句`, sender_id: 'u-1001' });
  await w.run();
  // Every row written again: the whole table is to be looked at, two rows at a time.
  w.made.db.prepare('UPDATE messages SET updated_at = ?').run(LATER);
  w.later(LATE_POLL_MS + 1);
  // The thread is ended inside the look, after its first batch: the progress report is where that happens.
  const stopped = await w.run({ batchRows: 2, onProgress: () => { throw new Error('stopped inside the look'); } }).catch((err) => err);
  assert.equal(stopped.message, 'stopped inside the look');
  const kept = w.cursor();
  assert.equal(kept.lateAfterId, 2, 'the look says how far it got');
  assert.equal(kept.lateSince, STAMP, 'and it has not moved on: the look is not over');
  // While the look was stopped, the archive wrote a row again under a newer moment: that is for the next look.
  w.made.touch(6, { text: '停着的时候改的', updated_at: '2026-12-09 09:40:00' });
  const done = await w.run({ batchRows: 2 });
  assert.equal(done.lateScanned, 3, 'the three rows that were not reached under the moment the look began with, not the six again, and not the one written under a newer moment');
  assert.equal(done.written, 3);
  assert.equal(w.message(5).text, '第 5 句');
  assert.equal(w.message(6).text, '第 6 句', 'left for the next look');
  // The look gone on with ends where it began, not where the archive has got to since.
  assert.equal(w.cursor().lateSince, LATER);
  w.later(LATE_POLL_MS + 1);
  // The next look takes every row written again from the moment the last one ended on, that moment included.
  assert.equal((await w.run({ batchRows: 2 })).lateScanned, 6, 'the five rows under the moment the last look ended on, and the newer one');
  assert.equal(w.message(6).text, '停着的时候改的');
});

test('the look is not due until its time, and a run that reads everything again does not look at all', async (t) => {
  const w = world(t, 'reread');
  four(w);
  await w.run();
  w.made.touch(1, { text: '改过的一句', updated_at: LATER });
  // The mapping is of another version: every row is read again from the first, and the look is left out of that run.
  w.db.prepare("UPDATE sync_state SET cursor = json_set(cursor, '$.mapVersion', 0) WHERE channel = 'qmx'").run();
  w.later(LATE_POLL_MS + 1);
  const again = await w.run();
  assert.deepEqual([again.written, again.lateScanned, again.caughtUp], [4, 0, true]);
  assert.equal(w.message(1).text, '改过的一句', 'read again, so written as it is now');
  // The look now begins from the moment that run started at, and is next due after its interval.
  assert.equal(w.cursor().lateSince, LATER);
  assert.equal(w.cursor().lateCheckedAt, w.at());
  w.made.touch(2, { text: '又改过的一句', updated_at: '2026-12-09 09:21:00' });
  const soon = await w.run();
  assert.equal(soon.lateScanned, 0, 'not due');
  w.later(LATE_POLL_MS + 1);
  assert.equal((await w.run()).lateScanned, 2, 'due: the one row written since, and the one written under the moment the re-reading began at');
});

test('when the archive was imported anew under other row ids, everything is read again, and a row left out loses its arrival number', async (t) => {
  const w = world(t, 'reimport');
  for (let i = 0; i < 5; i += 1) w.made.addMessage({ text: `第 ${i + 1} 句`, sender_id: 'u-1001' });
  await w.run();
  const group = w.talk('g-001');
  w.db.prepare('UPDATE conversations SET read_seq = 2 WHERE id = ?').run(group);
  w.made.reimport();
  // Two of them are gone from the archive now, and its counter starts again from the last row left.
  w.made.db.exec('DELETE FROM messages WHERE id > 3');
  w.made.db.prepare("UPDATE sqlite_sequence SET seq = (SELECT max(id) FROM messages) WHERE name = 'messages'").run();
  w.later(60000);
  const result = await w.run();
  assert.deepEqual([result.written, result.caughtUp], [3, true]);
  assert.equal(w.count('messages'), 5, 'a row the re-import left out is kept, as it is');
  // The re-import put the rows back the other way round (what was last by id is first now) and kept the first three ids:
  // those are now the third, the fourth and the fifth message, and the first two, which are gone, keep what they say without an arrival number.
  assert.deepEqual(
    [1, 2, 3, 4, 5].map((n) => w.message(n).archive_id),
    [0, 0, 3, 2, 1],
  );
  assert.equal(w.cursor().lastId, 3);
  assert.equal(w.cursor().topKey, uidOf(3), 'the key of the row that is at the cursor now');
  // The old numbers mean nothing: every conversation is read to the new last row, and nothing counts as new.
  assert.equal(w.db.prepare('SELECT read_seq FROM conversations WHERE id = ?').get(group).read_seq, 3);
  assert.equal(w.cursor().sinceId, 3);
});

test('when the mapping is of another version every row is made again, and nothing that is not in a row is touched', async (t) => {
  const w = world(t, 'remap');
  four(w);
  await w.run();
  const group = w.talk('g-001');
  w.db.prepare('UPDATE conversations SET read_seq = 2, pinned = 1 WHERE id = ?').run(group);
  w.db.prepare('INSERT INTO stars (message_id, at) VALUES (?, 1)').run(w.message(3).id);
  w.db.prepare("UPDATE sync_state SET cursor = json_set(cursor, '$.mapVersion', 0) WHERE channel = 'qmx'").run();
  const result = await w.run();
  assert.deepEqual([result.written, result.caughtUp, w.cursor().mapVersion], [4, true, MAP_VERSION]);
  assert.equal(w.count('messages'), 4);
  assert.equal(w.db.prepare('SELECT count(*) AS n FROM stars').get().n, 1, 'a star is not in a row of the sync');
  assert.equal(w.db.prepare('SELECT read_seq, pinned FROM conversations WHERE id = ?').get(group).read_seq, 2);
  assert.equal(w.cursor().sinceId, 4, 'the installation is not made again');
});

test('names are read again when the archive wrote to its name tables', async (t) => {
  const w = world(t, 'names');
  w.made.addMessage({ text: '第一句', sender_id: 'u-1001' });
  w.made.addMessage({ text: '第二句', sender_id: 'u-1001' });
  // A third message, written under a later moment: it is from there that the first look begins.
  w.made.addMessage({ text: '第三句', sender_id: 'u-1001', updated_at: '2026-12-09 09:01:00' });
  await w.run();
  assert.deepEqual([w.message(1).sender_name, w.message(2).sender_name], ['张三', '张三']);
  w.made.addPerson({ user_id: 'u-1001', name: '张三丰', dept_name: '办公室', updated_at: '2026-12-09 09:40:00' });
  w.made.addConversation({ conversation_id: 'g-001', conversation_type: 3, name: '新一组', updated_at: '2026-12-09 09:40:01' });
  // The first message is written again by the archive under its new name; the second is not.
  w.made.touch(1, { text: '第一句', updated_at: '2026-12-09 09:40:00' });
  w.later(LATE_POLL_MS + 1);
  await w.run();
  assert.equal(w.db.prepare("SELECT name FROM people WHERE ext_id = 'u-1001'").get().name, '张三丰');
  assert.equal(w.db.prepare("SELECT title FROM conversations WHERE ext_id = 'g-001'").get().title, '新一组');
  assert.deepEqual([w.message(1).sender_name, w.message(2).sender_name], ['张三丰', '张三'], 'a message keeps the name its sender had when it was written');
  assert.equal(w.cursor().namesAt, '2026-12-09 09:40:00|2026-12-09 09:40:01');
});

test('a sender the archive has no name for is known by the tail of their id, and is a contact all the same; the owner too is one, and is marked', async (t) => {
  // An archive whose name tables are empty: nobody is known yet, not even the owner.
  const w = world(t, 'unnamed', { empty: true });
  w.made.addMessage({ text: '无名者的一句', sender_id: 'u-77777777' });
  w.made.addMessage({ text: '带名字的一句', sender_id: 'u-88888888', sender_name: '王五' });
  w.made.addMessage({ text: '我的一句', sender_id: ME, is_self: 1 });
  w.made.addMessage({ text: '我的一句，行上没说', sender_id: ME, is_self: 0 });
  const result = await w.run();
  assert.equal(result.written, 4);
  assert.deepEqual([w.message(1).sender_name, w.message(2).sender_name], ['尾号7777', '王五']);
  assert.deepEqual(plain(w.db.prepare("SELECT ext_id, name, is_self FROM people WHERE ext_id IN (?, 'u-77777777', 'u-88888888') ORDER BY ext_id").all(ME)), [
    { ext_id: ME, name: '', is_self: 1 },
    { ext_id: 'u-77777777', name: '', is_self: 0 },
    { ext_id: 'u-88888888', name: '王五', is_self: 0 },
  ]);
  assert.deepEqual([w.message(3).is_self, w.message(4).is_self, w.message(3).sender_name], [1, 1, '尾号0001']);
  assert.ok(w.message(1).sender_id !== null, 'the sender is a contact, so that a page can ask for what they said');
});

test('an archive that is not there, or changed under the workbench, fails the run before anything is written', async (t) => {
  const w = world(t, 'changed');
  four(w);
  w.made.db.exec('ALTER TABLE messages RENAME COLUMN extra_json TO extra');
  await assert.rejects(w.run(), (err) => err instanceof ArchiveSchemaError && /the QMX archive has lost the column extra_json of messages/.test(err.message));
  assert.equal(w.count('messages'), 0);
  assert.equal(w.db.prepare("SELECT count(*) AS n FROM sync_state WHERE channel = 'qmx'").get().n, 0, 'not even a state is written of a run that could not begin');
  // A file that is no archive at all.
  const other = openQmxArchive(freshDbFile(path.join(fixture('qmx-archive-changed'), 'other.db')));
  t.after(() => other.close());
  assert.throws(() => checkQmxSchema(other), /the QMX archive has lost its me, people, conversations, messages table/);
});

test('stopped after a batch, the next run goes on from the cursor, and nothing comes in twice', async (t) => {
  const w = world(t, 'stopped');
  four(w);
  const cut = await w.run({ batchRows: 2, stopAfterBatches: 1 });
  assert.deepEqual([cut.written, cut.caughtUp, w.cursor().lastId], [2, false, 2]);
  // Not caught up: nothing is marked as installed yet.
  assert.equal(w.cursor().sinceId, undefined);
  assert.equal(w.db.prepare('SELECT read_seq FROM conversations WHERE ext_id = ?').get('g-001').read_seq, 0);
  assert.equal(w.cursor().startedAt, T0, 'but the moment of installation is the moment the first run began');
  const done = await w.run({ batchRows: 2 });
  assert.deepEqual([done.written, done.caughtUp, w.count('messages')], [2, true, 4]);
  assert.equal(w.cursor().sinceId, 4);
  assert.equal(w.db.prepare('SELECT read_seq FROM conversations WHERE ext_id = ?').get('g-001').read_seq, 4);
});

test('a conversation that first appears after the installation starts with nothing read: what was sent before the installation is not new in it, what came after is', async (t) => {
  const w = world(t, 'after');
  four(w);
  await w.run();
  // A private chat nobody had written in until now, and Li Si writing again in his.
  w.made.addPerson({ user_id: 'u-3003', name: '王五', updated_at: '2026-12-09 09:30:00' });
  w.later(60000);
  const newOne = FIRST_SENT + 30 * 60_000;
  assert.ok(newOne > T0, 'sent after the installation');
  w.made.addMessage({ text: '十天前的一句', sender_id: 'u-3003', conversation_id: 'u-3003', conversation_type: 1, sent_time_ms: FIRST_SENT - 86_400_000 });
  w.made.addMessage({ text: '刚发的一句', sender_id: 'u-3003', conversation_id: 'u-3003', conversation_type: 1, sent_time_ms: newOne });
  const fromLi = w.made.addMessage({ text: '在的', sender_id: 'u-2002', conversation_id: 'u-2002', conversation_type: 1, sent_time_ms: newOne });
  // In the group, where only a mention of the owner counts.
  w.made.addMessage({ text: '群里的一句', sender_id: 'u-1001', sent_time_ms: newOne });
  await w.run();
  const wang = w.talk('u-3003');
  assert.deepEqual(plain(w.db.prepare('SELECT read_seq, new_since, title FROM conversations WHERE id = ?').get(wang)), { read_seq: 0, new_since: T0, title: '' }, 'made from its messages: no name of its own yet');
  assert.equal(newCount(w.db, { id: wang, type: 'single' }), 1, 'only what was sent after the installation');
  // Made from its messages: the contact at its other end is the person the archive knows, and it gets the floor of the channel.
  assert.equal(w.db.prepare("SELECT p.name FROM conversations c JOIN people p ON p.id = c.peer_id WHERE c.id = ?").get(wang).name, '王五');
  // Li Si's chat was read to the last row at the installation: what he sent since is new — since the installation,
  // not since this run, which began a minute later.
  w.made.addMessage({ text: '装好半分钟后的那句', sender_id: 'u-2002', conversation_id: 'u-2002', conversation_type: 1, sent_time_ms: T0 + 30_000 });
  await w.run();
  assert.equal(newCount(w.db, { id: w.talk('u-2002'), type: 'single' }), 2);
  assert.deepEqual(plain(w.db.prepare('SELECT new_since FROM conversations WHERE ext_id = ?').get('u-3003')), { new_since: T0 });
  assert.equal(w.message(fromLi).text, '在的');
});

test('a row behind the cursor whose key the archive rewrote in place is the same message: the look writes it again under its new key, not twice', async (t) => {
  const w = world(t, 'rekeyed');
  four(w);
  // The owner's own send, which the archive keeps under a provisional key until the real one comes to it; and a row after it, so that it is not the row at the cursor.
  const mine = w.made.addMessage({ text: '好的，我来了', sender_id: ME, is_self: 1, message_uid: 'own_1796800004000_a1b2' });
  w.made.addMessage({ text: '那就这样定了。', sender_id: 'u-1001' });
  assert.equal((await w.run()).written, 6);
  const before = w.db.prepare("SELECT id, archive_id FROM messages WHERE channel = 'qmx' AND ext_uid = 'own_1796800004000_a1b2'").get();
  w.db.prepare('INSERT INTO stars (message_id, at) VALUES (?, 1)').run(before.id);
  // The real key comes to the archive later: the same row is given it where it stands, and written again under a later moment.
  w.made.touch(mine, { message_uid: 'uid-0000000000000005', updated_at: LATER });
  w.later(LATE_POLL_MS + 1);
  const again = await w.run();
  // Every row under the moment the look begins at is looked at, six here; what is written is six rows and not seven.
  assert.deepEqual([again.written, again.lateScanned, w.count('messages')], [6, 6, 6], 'written again, not made twice');
  const after = w.db.prepare("SELECT id, archive_id, is_self, text FROM messages WHERE channel = 'qmx' AND ext_uid = 'uid-0000000000000005'").get();
  assert.deepEqual(plain(after), { id: before.id, archive_id: mine, is_self: 1, text: '好的，我来了' }, 'the row that was there, under the key it has now, with its arrival number');
  assert.equal(w.db.prepare("SELECT count(*) AS n FROM messages WHERE ext_uid = 'own_1796800004000_a1b2'").get().n, 0, 'nothing is left under the key that was provisional');
  assert.equal(w.db.prepare('SELECT count(*) AS n FROM stars').get().n, 1, 'what the owner chose for the message stays with it');
  // The cursor stands on the row after it, and keeps that row's key: a run after reads nothing again.
  assert.equal(w.cursor().topKey, uidOf(6), 'the cursor still remembers the key of its own row');
  w.later(LATE_POLL_MS + 1);
  const once = await w.run();
  assert.deepEqual([once.written, once.lateScanned, w.count('messages')], [1, 1, 6], 'only the row written under the moment the look before ended on, and nothing is made twice');
});

test('the key of the row at the cursor being another key is not a re-import when the row is the same message re-keyed: nothing is read again, and what the owner had not read stays unread', async (t) => {
  const w = world(t, 'rekeyed-cursor');
  four(w);
  const mine = w.made.addMessage({ text: '好的，我来了', sender_id: ME, is_self: 1, message_uid: 'own_1796800004000_a1b2' });
  await w.run();
  const li = w.talk('u-2002');
  w.db.prepare('UPDATE conversations SET read_seq = 2 WHERE id = ?').run(li);
  const since = w.cursor().sinceId;
  // The real key comes before the next run: the row at the cursor no longer has the key the cursor remembers.
  w.made.touch(mine, { message_uid: 'uid-0000000000000005', updated_at: LATER });
  w.later(60000);
  const result = await w.run();
  assert.deepEqual([result.written, result.caughtUp, w.count('messages')], [0, true, 5], 'nothing new behind the cursor, and the look is not due: nothing is written');
  assert.equal(w.cursor().sinceId, since, 'not taken for a re-import');
  assert.equal(w.cursor().topKey, 'uid-0000000000000005', 'the cursor remembers the key the row has now');
  assert.equal(w.db.prepare("SELECT ext_uid FROM messages WHERE channel = 'qmx' AND archive_id = ?").get(mine).ext_uid, 'uid-0000000000000005', 'and the row here has it too, at once');
  assert.equal(w.db.prepare('SELECT read_seq FROM conversations WHERE id = ?').get(li).read_seq, 2, 'what the owner had not read is still not read');
  // The look, when it is due, finds the row written again and leaves it as it is.
  w.later(LATE_POLL_MS + 1);
  assert.deepEqual([w.count('messages'), (await w.run()).written], [5, 5], 'five rows written again, and five kept');
});

test('a reading of everything again does not make a re-keyed row twice either', async (t) => {
  const w = world(t, 'rekeyed-reread');
  four(w);
  w.made.addMessage({ text: '好的，我来了', sender_id: ME, is_self: 1, message_uid: 'own_1796800004000_a1b2' });
  w.made.addMessage({ text: '那就这样定了。', sender_id: 'u-1001' });
  await w.run();
  // Re-keyed, and then the mapping is of another version before the look had its turn.
  w.made.touch(5, { message_uid: 'uid-0000000000000005', updated_at: '2026-12-09 09:20:00' });
  w.db.prepare("UPDATE sync_state SET cursor = json_set(cursor, '$.mapVersion', 0) WHERE channel = 'qmx'").run();
  const again = await w.run();
  assert.deepEqual([again.written, w.count('messages')], [6, 6]);
  assert.equal(w.db.prepare("SELECT count(*) AS n FROM messages WHERE ext_uid LIKE 'own-%'").get().n, 0);
  assert.equal(w.db.prepare("SELECT archive_id FROM messages WHERE ext_uid = 'uid-0000000000000005'").get().archive_id, 5);
});

test('a row that says no sender has none: it is not named by the tail of an id that is not there', async (t) => {
  const w = world(t, 'no-sender');
  // A notice of the application: the archive keeps an empty sender on the row.
  const notice = w.made.addMessage({ text: '李四 加入了群聊', sender_id: '', sender_name: '', msg_type: 'system' });
  await w.run();
  assert.deepEqual([w.message(notice).sender_name, w.message(notice).sender_id], ['', null]);
  assert.equal(w.db.prepare('SELECT person FROM messages_fts WHERE rowid = ?').get(w.message(notice).id).person ?? '', '', 'and nothing is looked for in the index under a sender');
});

test('a row that says no type of its conversation does not turn a group the archive knows into something else', async (t) => {
  const w = world(t, 'no-type');
  // The archive keeps 0 on a row whose source said nothing; its table knows the group.
  const row = w.made.addMessage({ text: '没说类型的行', sender_id: 'u-1001', conversation_type: 0 });
  await w.run();
  assert.equal(w.db.prepare("SELECT type FROM conversations WHERE ext_id = 'g-001'").get().type, 'group');
  assert.equal(w.talk('g-001'), w.message(row).conv_id);
});

test('a contact’s department is brought up to date: one met in a batch before the archive’s table has them gets it with the next reading of the names, and one who moves keeps the new one', async (t) => {
  const w = world(t, 'dept');
  // A sender the archive's table does not have yet (it reads its contacts every six hours).
  w.made.addMessage({ text: '新同事的一句', sender_id: 'u-3003', sender_name: '王五' });
  await w.run();
  const dept = () => w.db.prepare("SELECT dept FROM people WHERE ext_id = 'u-3003'").get()?.dept;
  assert.equal(dept(), '', 'made from the message, which says no department');
  w.made.addPerson({ user_id: 'u-3003', name: '王五', dept_name: '综合部', updated_at: '2026-12-09 09:30:00' });
  w.later(60000);
  await w.run();
  assert.equal(dept(), '综合部', 'brought by the next reading of the names');
  w.made.addPerson({ user_id: 'u-3003', name: '王五', dept_name: '网络部', updated_at: '2026-12-09 09:40:00' });
  w.later(60000);
  await w.run();
  assert.equal(dept(), '网络部', 'and a move is followed');
});

test('a reading of everything again forgets a look that was cut short: the next look begins where the reading says, and a row written again meanwhile is not passed over', async (t) => {
  const w = world(t, 'late-forgotten');
  for (let i = 0; i < 6; i += 1) w.made.addMessage({ text: `第 ${i + 1} 句`, sender_id: 'u-1001' });
  await w.run();
  w.made.db.prepare('UPDATE messages SET updated_at = ?').run(LATER);
  w.later(LATE_POLL_MS + 1);
  const stopped = await w.run({ batchRows: 2, onProgress: () => { throw new Error('stopped inside the look'); } }).catch((err) => err);
  assert.equal(stopped.message, 'stopped inside the look');
  assert.equal(w.cursor().lateAfterId, 2, 'the look had got to the second row');
  // Then every row is read again, because the mapping is of another version.
  w.db.prepare("UPDATE sync_state SET cursor = json_set(cursor, '$.mapVersion', 0) WHERE channel = 'qmx'").run();
  assert.deepEqual([(await w.run({ batchRows: 2 })).written, w.cursor().lateAfterId, w.cursor().lateCeiling], [6, 0, undefined], 'the reading covered what the look had not reached, and no look is left half done');
  // A row written again after that reading is found by the next look, the first row among them.
  w.made.touch(1, { text: '再改的一句', updated_at: '2026-12-09 09:40:00' });
  w.later(LATE_POLL_MS + 1);
  assert.equal((await w.run({ batchRows: 2 })).lateScanned, 6);
  assert.equal(w.message(1).text, '再改的一句');
});
/** An owner's own send as the archive keeps it at first: under a provisional key (`own_`, a moment and a tail) until the real one comes to it. */
const OWN = 'own_1796800004000_a1b2';
const REAL = 'uid-0000000000000009';

/** Two rows in the group, the second the owner's own send under a provisional key. */
function ownTop(w) {
  w.made.addMessage({ text: '请今天下班前报送安全生产报表。', sender_id: 'u-1001' });
  w.made.addMessage({ text: '好的，我来了', sender_id: ME, is_self: 1, message_uid: OWN });
}

test('only a provisional key is brought up to date: a row at the cursor whose real key is another real key means an archive imported anew, and so does one whose provisional key is another provisional one', async (t) => {
  const w = world(t, 'another-real');
  four(w);
  await w.run();
  w.made.touch(4, { message_uid: REAL, updated_at: LATER });
  w.later(60000);
  const result = await w.run();
  assert.deepEqual([result.written, w.count('messages'), w.cursor().topKey], [4, 5, REAL], 'read again; the row that is at the cursor now is made under its own key, and the one that was there is left as it is');
  assert.deepEqual([w.message(4).archive_id, w.db.prepare('SELECT archive_id FROM messages WHERE ext_uid = ?').get(REAL).archive_id], [0, 4]);

  const other = world(t, 'another-own');
  ownTop(other);
  await other.run();
  other.made.touch(2, { message_uid: 'own_1796800005000_c3d4', updated_at: LATER });
  other.later(60000);
  const again = await other.run();
  assert.deepEqual([again.written, other.count('messages'), other.cursor().topKey], [2, 3, 'own_1796800005000_c3d4'], 'a provisional key is not one the real key came to');
  assert.equal(other.db.prepare('SELECT archive_id FROM messages WHERE ext_uid = ?').get(OWN).archive_id, 0);
});

for (const [what, change] of [
  ['sent at another moment', { sent_time_ms: FIRST_SENT + 500_000 }],
  ['not the owner’s own', { is_self: 0, sender_id: 'u-1001' }],
  ['of another conversation', { conversation_id: 'g-002' }],
]) {
  test(`a row at the cursor that is another message means an archive imported anew, though the row remembered there was kept under a provisional key: ${what}`, async (t) => {
    const w = world(t, `another-${Object.keys(change).join('-')}`);
    ownTop(w);
    await w.run();
    w.made.touch(2, { message_uid: REAL, updated_at: LATER, ...change });
    w.later(60000);
    const result = await w.run();
    assert.deepEqual([result.written, w.count('messages'), w.cursor().topKey], [2, 3, REAL], 'read again, and the row that is at the cursor now is made as another message');
    assert.equal(w.db.prepare('SELECT archive_id FROM messages WHERE ext_uid = ?').get(OWN).archive_id, 0, 'the row that was there is left as it is, without an arrival number');
  });
}

test('the row remembered at the cursor is looked for at the cursor’s own row', async (t) => {
  const w = world(t, 'another-row');
  ownTop(w);
  await w.run();
  // The row kept here is not where the cursor points (as after ids that moved without being seen): so it is not the row that was given a key.
  w.db.prepare('UPDATE messages SET archive_id = 1 WHERE ext_uid = ?').run(OWN);
  w.made.touch(2, { message_uid: REAL, updated_at: LATER });
  w.later(60000);
  const result = await w.run();
  assert.deepEqual([result.written, w.count('messages'), w.cursor().topKey], [2, 3, REAL]);
});
test('a conversation the owner read while the first import was still going is not taken as read to the end by the import when it gets there: what came in meanwhile is new', async (t) => {
  const w = world(t, 'first-read');
  four(w);
  // The first run is stopped after one batch of three rows.
  assert.equal((await w.run({ batchRows: 3, stopAfterBatches: 1 })).caughtUp, false);
  assert.equal(w.cursor().sinceId, undefined, 'not caught up yet');
  const li = w.talk('u-2002');
  // The owner opens the private chat on the page meanwhile: it is read as far as it goes, three rows.
  w.db.prepare('UPDATE conversations SET read_seq = 3 WHERE id = ?').run(li);
  // And a message comes in before the import goes on, sent after the installation.
  const urgent = w.made.addMessage({ text: '在吗，急事', sender_id: 'u-2002', conversation_id: 'u-2002', conversation_type: 1, sent_time_ms: T0 + 60_000, updated_at: '2026-12-09 09:01:00' });
  w.later(60000);
  assert.equal((await w.run()).caughtUp, true);
  assert.equal(w.cursor().sinceId, 5, 'caught up now');
  assert.equal(w.db.prepare('SELECT read_seq FROM conversations WHERE id = ?').get(li).read_seq, 3, 'where the owner had read to, and no further');
  assert.deepEqual([newCount(w.db, { id: li, type: 'single' }), w.message(urgent).text], [1, '在吗，急事'], 'the message that came in meanwhile is new');
  // A conversation the owner did not open is taken as read to the end: nothing of the first import is new.
  assert.equal(w.db.prepare('SELECT read_seq FROM conversations WHERE id = ?').get(w.talk('g-001')).read_seq, 5);
});
test('a re-key that lands while a run is going on is not left half done: the look that gives the cursor’s row its new key moves the cursor’s key with it', async (t) => {
  const w = world(t, 'rekeyed-meanwhile');
  four(w);
  w.made.addMessage({ text: '好的，我来了', sender_id: ME, is_self: 1, message_uid: 'own_1796800004000_a1b2' });
  await w.run();
  const li = w.talk('u-2002');
  w.db.prepare('UPDATE conversations SET read_seq = 2 WHERE id = ?').run(li);
  // The archive gives the row at the cursor its real key after the next run has looked to see whether the row moved,
  // and before that run's look behind the cursor reads the row. The archive is watched for the moment its names are read.
  let landed = false;
  const archive = new Proxy(w.archive, {
    get(target, name) {
      if (name === 'prepare') {
        return (sql) => {
          if (!landed && sql.includes('FROM people')) {
            landed = true;
            w.made.touch(5, { message_uid: 'uid-0000000000000005', updated_at: LATER });
          }
          return target.prepare(sql);
        };
      }
      const value = Reflect.get(target, name);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  w.later(LATE_POLL_MS + 1);
  const looked = await w.run({ archive });
  assert.equal(landed, true, 'the re-key landed in the middle of the run');
  assert.deepEqual([looked.written, looked.lateScanned, w.count('messages')], [5, 5, 5]);
  // The row and the cursor were given the key together.
  assert.equal(w.cursor().topKey, 'uid-0000000000000005', 'the cursor remembers the key the row has now');
  assert.equal(w.db.prepare('SELECT ext_uid FROM messages WHERE channel = ? AND archive_id = 5').get('qmx').ext_uid, 'uid-0000000000000005');
  // So the run after is no re-import.
  w.later(LATE_POLL_MS + 1);
  const next = await w.run();
  assert.deepEqual([next.written, next.caughtUp, w.count('messages')], [1, true, 5], 'the row written under the newer moment again, and nothing else');
  assert.equal(w.cursor().sinceId, 5, 'not taken for a re-import');
  assert.equal(w.db.prepare('SELECT read_seq FROM conversations WHERE id = ?').get(li).read_seq, 2, 'what the owner had not read is still not read');
});

test('a reading of everything again after the archive was imported anew, cut short after a batch, is begun again by the next run and ends as a re-import ends, though the cursor still remembers a provisional key', async (t) => {
  const w = world(t, 'reimport-cut');
  for (let i = 0; i < 3; i += 1) w.made.addMessage({ text: `第 ${i + 1} 句`, sender_id: 'u-1001' });
  w.made.addMessage({ text: '好的，我来了', sender_id: ME, is_self: 1, message_uid: 'own_1796800004000_a1b2' });
  await w.run();
  const group = w.talk('g-001');
  w.db.prepare('UPDATE conversations SET read_seq = 1 WHERE id = ?').run(group);
  // The archive is imported anew: the rows come back the other way round, and one of them is gone.
  w.made.reimport();
  w.made.db.exec('DELETE FROM messages WHERE id > 3');
  w.made.db.prepare("UPDATE sqlite_sequence SET seq = (SELECT max(id) FROM messages) WHERE name = 'messages'").run();
  w.later(60000);
  // The reading is cut short after its first batch: the cursor has moved, and still remembers the key from before.
  const cut = await w.run({ batchRows: 2, stopAfterBatches: 1 });
  assert.deepEqual([cut.caughtUp, cut.written, w.cursor().lastId, w.cursor().topKey], [false, 2, 2, 'own_1796800004000_a1b2']);
  const done = await w.run({ batchRows: 2 });
  // Begun again at the first row, and ended as a re-import ends: the row the re-import left out loses its arrival number, and everything is read to the new last row.
  assert.deepEqual([done.written, done.caughtUp, w.count('messages')], [3, true, 4]);
  assert.deepEqual(
    [1, 2, 3].map((n) => w.message(n).archive_id),
    [0, 3, 2],
    'the first row of before is gone from the archive; the second is its third row now, and the third its second',
  );
  assert.equal(w.db.prepare("SELECT archive_id FROM messages WHERE ext_uid = 'own_1796800004000_a1b2'").get().archive_id, 1, 'and the owner’s own send is the first row now');
  assert.equal(w.db.prepare('SELECT read_seq FROM conversations WHERE id = ?').get(group).read_seq, 3);
  assert.deepEqual([w.cursor().sinceId, w.cursor().topKey, w.cursor().rereading], [3, uidOf(2), undefined]);
  // The run after is an ordinary one: the new row is the only thing written.
  w.made.addMessage({ text: '重来以后的新消息', sender_id: 'u-1001' });
  w.later(60000);
  assert.deepEqual([(await w.run({ batchRows: 2 })).written, w.count('messages')], [1, 5]);
});

test('the same when the row a cut reading stopped at carries the very key the cursor remembers: the key alone would say nothing was the matter', async (t) => {
  const w = world(t, 'reimport-cut-same-key');
  for (let i = 0; i < 4; i += 1) w.made.addMessage({ text: `第 ${i + 1} 句`, sender_id: 'u-1001' });
  await w.run();
  const group = w.talk('g-001');
  w.db.prepare('UPDATE conversations SET read_seq = 1 WHERE id = ?').run(group);
  // Imported anew with the rows the other way round: the first row of the new archive is the one the cursor stands on.
  w.made.reimport();
  w.later(60000);
  const cut = await w.run({ batchRows: 1, stopAfterBatches: 1 });
  assert.deepEqual([cut.caughtUp, w.cursor().lastId, w.cursor().topKey], [false, 1, uidOf(4)]);
  const done = await w.run({ batchRows: 2 });
  assert.deepEqual([done.written, done.caughtUp], [4, true], 'begun again at the first row');
  assert.deepEqual([w.cursor().sinceId, w.db.prepare('SELECT read_seq FROM conversations WHERE id = ?').get(group).read_seq], [4, 4], 'and ended as a re-import ends');
});
test('a row at the cursor’s own place under some third key is not the row the cursor remembers: that is an archive imported anew', async (t) => {
  const w = world(t, 'third-key');
  ownTop(w);
  await w.run();
  // Neither the key the cursor remembers nor the one the archive has for that row now: the row here is not that row.
  w.db.prepare('UPDATE messages SET ext_uid = ? WHERE archive_id = 2').run('uid-0000000000000007');
  w.made.touch(2, { message_uid: REAL, updated_at: LATER });
  w.later(60000);
  const result = await w.run();
  assert.deepEqual([result.written, w.count('messages'), w.cursor().topKey], [2, 3, REAL]);
});
