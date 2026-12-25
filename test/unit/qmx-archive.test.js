import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { ArchiveSchemaError, ArchiveUnavailableError } from '../../src/sync/open.js';
import {
  allConversations,
  allPeople,
  checkQmxSchema,
  lastWrittenAt,
  maxMessageId,
  meOf,
  namesStamp,
  newRows,
  openQmxArchive,
  QMX_MESSAGE_COLUMNS,
  QMX_TABLES,
  tapHeartbeat,
  updatedRows,
} from '../../src/sync/qmx/archive.js';
import { makeQmxArchive, ME, STAMP } from '../helpers/qmx-archive.js';
import { fixture, freshDbFile } from '../helpers.js';

const close = (t, db) => t.after(() => db.close());

test('the archive is opened to read only, and what cannot be had is said in the channel’s name', (t) => {
  const made = makeQmxArchive('open');
  close(t, made.db);
  const archive = openQmxArchive(made.file);
  t.after(() => archive.close());
  // Read only: nothing can be written through it.
  assert.throws(() => archive.exec("INSERT INTO messages (message_uid, conversation_id, sender_id, sent_time, sent_time_ms, sent_time_iso, first_seen_at, updated_at) VALUES ('x', 'g', 'u', 1, 1000, '', '', '')"), /readonly/i);
  const nowhere = path.join(fixture('qmx-archive-open'), 'nowhere.db');
  assert.throws(() => openQmxArchive(nowhere), (err) => err instanceof ArchiveUnavailableError && err.message === `the QMX archive is not at ${nowhere}`);
});

test('a table or a column gone stops the channel before anything is read', (t) => {
  const made = makeQmxArchive('schema');
  close(t, made.db);
  const archive = openQmxArchive(made.file);
  t.after(() => archive.close());
  assert.doesNotThrow(() => checkQmxSchema(archive));
  made.db.exec('ALTER TABLE messages RENAME COLUMN updated_at TO touched_at');
  assert.throws(
    () => checkQmxSchema(archive),
    (err) => err instanceof ArchiveSchemaError && err.message === 'the QMX archive has lost the column updated_at of messages; this channel is off until the import is taught the new archive',
  );
  made.db.exec('ALTER TABLE messages RENAME COLUMN touched_at TO updated_at');
  made.db.exec('DROP TABLE health');
  // The heartbeat is asked for, not read for keeps: without its table there is simply none.
  assert.doesNotThrow(() => checkQmxSchema(archive));
  made.db.exec('DROP TABLE people');
  assert.throws(() => checkQmxSchema(archive), /the QMX archive has lost its people table; this channel is off/);
  // Only the columns the import reads are insisted on.
  assert.ok(QMX_MESSAGE_COLUMNS.every((name) => made.db.prepare('PRAGMA table_info(messages)').all().some((column) => column.name === name)));
  assert.ok(!QMX_MESSAGE_COLUMNS.includes('fts_text') && !QMX_MESSAGE_COLUMNS.includes('quote_text'));
  assert.deepEqual([...QMX_TABLES], ['me', 'people', 'conversations', 'messages']);
});

test('the rows after the cursor come in the order of their id, and none before it', (t) => {
  const made = makeQmxArchive('rows');
  close(t, made.db);
  made.addMessage({ text: '一' });
  made.addMessage({ text: '二' });
  made.addMessage({ text: '三' });
  const archive = openQmxArchive(made.file);
  t.after(() => archive.close());
  const rows = [...newRows(archive, 0, 10)];
  assert.deepEqual(
    rows.map((row) => [row.id, row.message_uid, row.text, row.sent_time_ms, row.msg_type, row.updated_at]),
    [
      [1, 'uid-0000000000000001', '一', 1796800000000, 'text', STAMP],
      [2, 'uid-0000000000000002', '二', 1796800001000, 'text', STAMP],
      [3, 'uid-0000000000000003', '三', 1796800002000, 'text', STAMP],
    ],
  );
  assert.deepEqual([...newRows(archive, 1, 10)].map((row) => row.id), [2, 3]);
  assert.deepEqual([...newRows(archive, 1, 1)].map((row) => row.id), [2]);
  assert.deepEqual([...newRows(archive, 3, 10)], []);
});

test('the rows written again are those whose updated_at is at or after the one remembered and at or before the end of the look', (t) => {
  const made = makeQmxArchive('again');
  close(t, made.db);
  const first = made.addMessage({ text: 'first' });
  const second = made.addMessage({ text: 'second' });
  const third = made.addMessage({ text: 'third' });
  // Two rows changed under one second, and a third under a later one.
  made.touch(first, { text: 'first, whole', updated_at: '2026-12-09 09:10:00' });
  made.touch(second, { text: 'second, whole', updated_at: '2026-12-09 09:10:00' });
  made.touch(third, { text: 'third, whole', updated_at: '2026-12-09 09:20:00' });
  const archive = openQmxArchive(made.file);
  t.after(() => archive.close());
  const ids = (after, before, since, till) => [...updatedRows(archive, after, before, since, till, 10)].map((row) => row.id);
  // Nothing remembered yet: everything that was written again up to a quarter past.
  assert.deepEqual(ids(0, 3, '', '2026-12-09 09:14:59'), [1, 2]);
  // The lower bound is closed: a look that remembers the very second of those two takes them again.
  assert.deepEqual(ids(0, 3, '2026-12-09 09:10:00', '2026-12-09 09:14:59'), [1, 2]);
  // The upper bound is closed too, and the rows are cut to those before the cursor and after the place a look got to.
  assert.deepEqual(ids(0, 3, '2026-12-09 09:10:01', '2026-12-09 09:20:00'), [3]);
  assert.deepEqual(ids(1, 3, '', '2026-12-09 09:20:00'), [2, 3]);
  assert.deepEqual(ids(0, 2, '', '2026-12-09 09:20:00'), [1, 2]);
  assert.deepEqual(ids(3, 3, '', '2026-12-09 09:20:00'), []);
  // A page is a page.
  assert.deepEqual([...updatedRows(archive, 0, 3, '', '2026-12-09 09:20:00', 2)].map((row) => row.id), [1, 2]);
});

test('the stamps of the archive: its largest id, the newest moment it wrote, and the moment its name tables were written to', (t) => {
  const made = makeQmxArchive('stamps');
  close(t, made.db);
  const empty = openQmxArchive(made.file);
  assert.equal(maxMessageId(empty), 0);
  assert.equal(lastWrittenAt(empty), '');
  empty.close();
  const one = made.addMessage({ text: '一' });
  made.addMessage({ text: '二' });
  made.touch(one, { updated_at: '2026-12-09 09:30:00' });
  made.addPerson({ user_id: 'u-2001', name: '李四', updated_at: '2026-12-08 22:46:39' });
  made.addConversation({ conversation_id: 'g-002', name: '二组', updated_at: '2026-12-09 09:07:38' });
  const archive = openQmxArchive(made.file);
  t.after(() => archive.close());
  assert.equal(maxMessageId(archive), 2);
  // The newest moment any row says it was written, not the stamp of the last row by id.
  assert.equal(lastWrittenAt(archive), '2026-12-09 09:30:00');
  assert.equal(namesStamp(archive), '2026-12-08 22:46:39|2026-12-09 09:07:38');
});

test('the owner, the people, the conversations and the tap heartbeat', (t) => {
  const made = makeQmxArchive('names');
  close(t, made.db);
  made.addPerson({ user_id: 'u-1001', name: '张三', dept_name: '办公室', position: '科员' });
  made.addConversation({ conversation_id: 'g-001', name: '一组', conversation_type: 3 });
  made.addConversation({ conversation_id: ME.replace('me-', 'u-'), name: '李四', conversation_type: 1 });
  made.setTap('2026-12-09 09:40:00');
  const archive = openQmxArchive(made.file);
  t.after(() => archive.close());
  assert.equal(meOf(archive).userId, ME);
  assert.deepEqual([...allPeople(archive)].map((row) => ({ ...row })), [{ user_id: 'u-1001', name: '张三', dept_name: '办公室', position: '科员', updated_at: STAMP }]);
  assert.deepEqual(
    [...allConversations(archive)].map((row) => [row.conversation_id, row.conversation_type, row.name]),
    [
      ['g-001', 3, '一组'],
      ['u-0000000000000001', 1, '李四'],
    ],
  );
  assert.equal(tapHeartbeat(archive), '2026-12-09 09:40:00');
  // An archive with no owner yet, and one that keeps no table of health.
  made.db.exec('DELETE FROM me');
  made.db.exec('DROP TABLE health');
  assert.equal(meOf(archive).userId, '');
  assert.equal(tapHeartbeat(archive), null);
});

test('a fresh file is not the archive: opening what is not there is one error, and an empty file is not opened as one', (t) => {
  const made = makeQmxArchive('fresh');
  close(t, made.db);
  const other = freshDbFile(path.join(fixture('qmx-archive-fresh'), 'other.db'));
  const archive = openQmxArchive(other);
  // A file with no tables of the archive fails the schema check, and says so, before any statement is made of it.
  assert.throws(() => checkQmxSchema(archive), /the QMX archive has lost its me, people, conversations, messages table/);
  archive.close();
});
