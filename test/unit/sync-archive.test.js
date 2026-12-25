import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  ARCHIVE_MESSAGE_COLUMNS,
  ArchiveSchemaError,
  ArchiveUnavailableError,
  allConversations,
  allUsers,
  archiveAccounts,
  checkArchiveSchema,
  lastSyncedAt,
  lastWrittenAt,
  maxMessageId,
  newRows,
  openArchive,
  updatedRows,
} from '../../src/sync/wecom/archive.js';
import { ARCHIVE_ACCOUNT, FIRST_SYNCED_AT, makeArchive } from '../helpers/archive.js';
import { fixture } from '../helpers.js';

test('the archive is opened to read only, with a wait for its lock', (t) => {
  const made = makeArchive('readonly');
  t.after(() => made.db.close());
  const archive = openArchive(made.file);
  t.after(() => archive.close());
  assert.equal(archive.prepare('pragma busy_timeout').get().timeout, 15000);
  assert.equal(archive.prepare('pragma query_only').get().query_only, 1);
  assert.throws(() => archive.exec("INSERT INTO messages (message_id, conversation_id) VALUES (999, 'R:x')"), /readonly/i);
  // Not by that setting alone: with it off, the file is still not to be written through this connection.
  archive.exec('pragma query_only = OFF');
  assert.throws(() => archive.exec("INSERT INTO messages (message_id, conversation_id) VALUES (999, 'R:y')"), /readonly/i);
  assert.equal(made.db.prepare('SELECT count(*) AS n FROM messages').get().n, 0);
});

test('a file that is not there is named as that; a file that is no database, in the words of SQLite', (t) => {
  assert.throws(() => openArchive(path.join(fixture('archive-none'), 'nowhere.db')), (err) => err instanceof ArchiveUnavailableError && /nowhere\.db/.test(err.message));
  const file = path.join(fixture('archive-none'), 'garbage.db');
  writeFileSync(file, 'this is no sqlite database. '.repeat(100));
  const archive = openArchive(file);
  t.after(() => archive.close());
  assert.throws(() => checkArchiveSchema(archive), (err) => !(err instanceof ArchiveSchemaError) && err.errcode === 26);
});

test('the columns the import expects are the twenty-five the archive has', () => {
  assert.equal(ARCHIVE_MESSAGE_COLUMNS.length, 25);
  assert.equal(new Set(ARCHIVE_MESSAGE_COLUMNS).size, 25);
});

test('a changed archive is named by what it lost', (t) => {
  const made = makeArchive('changed');
  t.after(() => made.db.close());
  const archive = openArchive(made.file);
  t.after(() => archive.close());
  checkArchiveSchema(archive);
  made.db.exec('ALTER TABLE messages RENAME COLUMN voice_text TO voice');
  assert.throws(() => checkArchiveSchema(archive), (err) => err instanceof ArchiveSchemaError && /voice_text/.test(err.message));
  made.db.exec('ALTER TABLE messages RENAME COLUMN voice TO voice_text');
  made.db.exec('DROP TABLE users');
  assert.throws(() => checkArchiveSchema(archive), (err) => err instanceof ArchiveSchemaError && /users/.test(err.message));
});

test('new rows come after the cursor, in the order of the cursor, with the large identifiers as text', (t) => {
  const made = makeArchive('cursor');
  t.after(() => made.db.close());
  for (let i = 0; i < 5; i += 1) made.addMessage({ text: `message ${i}`, sender_id: i === 3 ? '31415926535897932' : 10001 });
  const archive = openArchive(made.file);
  t.after(() => archive.close());
  assert.equal(maxMessageId(archive), 5);
  const rows = [...newRows(archive, 2, 2)];
  assert.deepEqual(rows.map((row) => row.id), [3, 4]);
  assert.equal(rows[1].sender_id, '31415926535897932');
  assert.equal(rows[0].account_id, ARCHIVE_ACCOUNT);
  assert.deepEqual([...newRows(archive, 5, 5000)], []);
});

test('rows written again are the ones before the cursor that were touched later, and not later than the moment the look ends with', (t) => {
  const made = makeArchive('late');
  t.after(() => made.db.close());
  for (let i = 0; i < 5; i += 1) made.addMessage({ text: `message ${i}`, msg_type: i % 2 === 0 ? 'voice' : 'text' });
  made.touch(2, { revoke: true, synced_at: '2026-12-01 10:00:00' });
  made.touch(4, { voice_text: 'late transcript', synced_at: '2026-12-01 10:05:00' });
  const archive = openArchive(made.file);
  t.after(() => archive.close());
  // Everything up to the moment the archive had got to when the look began.
  const till = '2026-12-01 10:10:00';
  const rows = [...updatedRows(archive, 0, 5, FIRST_SYNCED_AT, till, 100)];
  assert.deepEqual(rows.map((row) => row.id), [2, 4]);
  assert.equal(rows[0].msg_type, 'revoked');
  assert.equal(rows[1].voice_text, 'late transcript');
  // Paged from the row after the first of them: the rest, and not the first again.
  assert.deepEqual([...updatedRows(archive, 2, 5, FIRST_SYNCED_AT, till, 100)].map((row) => row.id), [4]);
  // Nothing behind the cursor is looked at here.
  made.addMessage({ text: 'a new one', synced_at: '2026-12-01 11:00:00' });
  assert.deepEqual([...updatedRows(archive, 0, 5, FIRST_SYNCED_AT, till, 100)].map((row) => row.id), [2, 4]);
  // The moment itself is within the look; what was written under a later moment, while the look went on, is for the next one.
  made.touch(1, { revoke: true, synced_at: till });
  made.touch(3, { revoke: true, synced_at: '2026-12-01 10:10:01' });
  assert.deepEqual([...updatedRows(archive, 0, 5, FIRST_SYNCED_AT, till, 100)].map((row) => row.id), [1, 2, 4]);
  // Asked to take the moment it looks from as well, the rows that carry it are in; otherwise only what is after it.
  assert.deepEqual([...updatedRows(archive, 0, 5, '2026-12-01 10:00:00', till, 100, true)].map((row) => row.id), [1, 2, 4]);
  assert.deepEqual([...updatedRows(archive, 0, 5, '2026-12-01 10:00:00', till, 100, false)].map((row) => row.id), [1, 4]);
  // The last moment the archive wrote a row with.
  assert.equal(lastWrittenAt(archive), '2026-12-01 11:00:00');
});

test('accounts come by their id only, with the time of the archive last sync, and conversations and users whole', (t) => {
  const made = makeArchive('names');
  t.after(() => made.db.close());
  made.addUser({ user_id: 10001, name: 'Zhang' });
  made.addUser({ user_id: '31415926535897932', name: 'External' });
  made.addConversation({ conversation_id: 'R:1001', conv_type: 'room', name: 'Room' });
  const archive = openArchive(made.file);
  t.after(() => archive.close());
  assert.deepEqual(archiveAccounts(archive), [ARCHIVE_ACCOUNT]);
  assert.equal(lastSyncedAt(archive), FIRST_SYNCED_AT);
  made.setLastSyncAt('2026-12-03 15:08:01');
  assert.equal(lastSyncedAt(archive), '2026-12-03 15:08:01');
  assert.deepEqual([...allUsers(archive)].map((user) => user.user_id).sort(), ['10001', '31415926535897932']);
  assert.deepEqual([...allConversations(archive)].map((c) => c.name), ['Room']);
});
