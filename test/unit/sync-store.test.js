import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { openDatabase, migrate, openThreadConnection } from '../../src/db/index.js';
import { searchExpression } from '../../src/db/fts.js';
import { messageOf } from '../../src/sync/wecom/map.js';
import { inTransaction, readSyncState, rekeyMessage, upsertConversations, upsertMessages, upsertPeople, writeSyncState } from '../../src/sync/store.js';
import { ARCHIVE_ACCOUNT, makeArchive } from '../helpers/archive.js';
import { fixture, freshDbFile, migrated } from '../helpers.js';

const SPOT = { convId: 7, conversationTitle: '安全生产群', senderId: 42, senderName: '张三' };
const NOW = 1796300000000;

/** The ids of the messages whose index holds the word. */
const found = (db, word) => {
  const expression = searchExpression(word);
  return expression === '' ? [] : db.prepare('SELECT rowid AS id FROM messages_fts WHERE messages_fts MATCH ? ORDER BY rowid').all(expression).map((row) => row.id);
};
/** Rows come back without a prototype; compared as plain objects. */
const plain = (value) => JSON.parse(JSON.stringify(value));
const attachmentsOf = (db, id) => plain(db.prepare('SELECT kind, filename, local_path FROM attachments WHERE message_id = ? ORDER BY id').all(id));

/** An archive row shaped like the ones the import reads, without an archive. */
const archiveRow = (fields) => ({
  id: 1,
  account_id: ARCHIVE_ACCOUNT,
  source_table: 'message_table',
  message_id: 1,
  conversation_id: 'R:1001',
  conversation_name: '',
  sender_id: '10001',
  sender_name: '',
  send_time: 1795400000,
  msg_type: 'text',
  is_revoked: 0,
  text: '',
  quote_json: '',
  mentions_json: '',
  media_json: '',
  local_path: '',
  voice_text: '',
  ocr_text: '',
  synced_at: '2026-11-25 09:00:00',
  ...fields,
});

test('conversations and people are written once, and a second write changes only what changed', () => {
  const db = migrated();
  const first = upsertConversations(db, [
    { channel: 'wecom', extId: 'c1', type: 'group', title: '旧群名', lastMsgAt: 1000, updatedAt: NOW },
    { channel: 'wecom', extId: 'c2', type: 'single', title: '', lastMsgAt: 0, updatedAt: NOW },
  ]);
  assert.equal(first.get('c1'), 1);
  assert.equal(first.get('c2'), 2);
  const second = upsertConversations(db, [
    { channel: 'wecom', extId: 'c1', type: 'group', title: '新群名', lastMsgAt: 0, updatedAt: NOW + 1 },
    { channel: 'wecom', extId: 'c3', type: 'app', title: '通知', lastMsgAt: 5, updatedAt: NOW + 1 },
  ]);
  assert.equal(second.get('c1'), 1);
  assert.equal(second.size, 2);
  const rows = db.prepare('SELECT channel, ext_id, type, title, last_msg_at, updated_at FROM conversations ORDER BY id').all();
  assert.deepEqual(plain(rows), [
    { channel: 'wecom', ext_id: 'c1', type: 'group', title: '新群名', last_msg_at: 1000, updated_at: NOW + 1 },
    { channel: 'wecom', ext_id: 'c2', type: 'single', title: '', last_msg_at: 0, updated_at: NOW },
    { channel: 'wecom', ext_id: 'c3', type: 'app', title: '通知', last_msg_at: 5, updated_at: NOW + 1 },
  ]);

  const owner = upsertPeople(db, [
    { channel: 'wecom', extId: 'p1', name: '张三', dept: '', isSelf: 0 },
    { channel: 'wecom', extId: 'me', name: '我', dept: '', isSelf: 1 },
  ]);
  assert.equal(owner.get('p1'), 1);
  const again = upsertPeople(db, [
    { channel: 'wecom', extId: 'p1', name: '', dept: '', isSelf: 0 },
    { channel: 'wecom', extId: 'me', name: '我改名', dept: '', isSelf: 0 },
    { channel: 'wecom', extId: 'p2', name: '李四', dept: '', isSelf: 0 },
  ]);
  assert.equal(again.get('p1'), 1);
  assert.equal(again.size, 3);
  assert.deepEqual(plain(db.prepare('SELECT ext_id, name, is_self FROM people ORDER BY id').all()), [
    { ext_id: 'p1', name: '张三', is_self: 0 },
    { ext_id: 'me', name: '我改名', is_self: 1 },
    { ext_id: 'p2', name: '李四', is_self: 0 },
  ]);
});

test('the contact at the other end of a single chat is kept when a later write does not name one, and must be a contact that is there', () => {
  const db = migrated();
  const [zhang] = upsertPeople(db, [{ channel: 'wecom', extId: 'p1', name: '张三', dept: '', isSelf: 0 }]).values();
  const written = upsertConversations(db, [{ channel: 'wecom', extId: 'c1', type: 'single', title: '张三', lastMsgAt: 0, updatedAt: NOW, peerId: zhang }]);
  assert.equal(written.get('c1'), 1);
  upsertConversations(db, [{ channel: 'wecom', extId: 'c1', type: 'single', title: '新名', lastMsgAt: 0, updatedAt: NOW + 1 }]);
  assert.deepEqual(plain(db.prepare('SELECT peer_id, title FROM conversations').all()), [{ peer_id: zhang, title: '新名' }]);
  // A name refresh that knows of the chat again says the same contact: nothing changes.
  upsertConversations(db, [{ channel: 'wecom', extId: 'c1', type: 'single', title: '新名', lastMsgAt: 0, updatedAt: NOW + 2, peerId: null }]);
  assert.equal(db.prepare('SELECT peer_id FROM conversations').get().peer_id, zhang);
  assert.throws(() => upsertConversations(db, [{ channel: 'wecom', extId: 'c2', type: 'single', title: '', lastMsgAt: 0, updatedAt: NOW, peerId: 999 }]), /FOREIGN KEY/);
  // A conversation written before there was anyone to name gets its contact when a write names one, as a database of the first version does when it is read again.
  upsertConversations(db, [{ channel: 'wecom', extId: 'c3', type: 'single', title: '李四', lastMsgAt: 0, updatedAt: NOW }]);
  upsertConversations(db, [{ channel: 'wecom', extId: 'c3', type: 'single', title: '李四', lastMsgAt: 0, updatedAt: NOW + 1, peerId: zhang }]);
  assert.equal(db.prepare("SELECT peer_id FROM conversations WHERE ext_id = 'c3'").get().peer_id, zhang);
});

test('a message is written once by its key in the channel, with its attachments and its index, and a late update replaces all three', () => {
  const db = migrated();
  upsertConversations(db, [{ channel: 'wecom', extId: 'c7', type: 'group', title: '安全生产群', lastMsgAt: 0, updatedAt: NOW }]);
  // The conversation the spot names has whatever id it took.
  const convId = db.prepare("SELECT id FROM conversations WHERE ext_id = 'c7'").get().id;
  const senderId = upsertPeople(db, [{ channel: 'wecom', extId: 'p1', name: '张三', isSelf: 0 }]).get('p1');
  const spot = { ...SPOT, convId, senderId };

  const image = JSON.stringify([
    { kind: 'image', name: '现场.png', size: 10, md5: '1', file_id: 'HIDDEN', local_path: 'E:\\WXWork\\x\\Cache\\Image\\现场.png' },
    { kind: 'file', name: '报表.xlsx', size: 20, md5: '2' },
  ]);
  db.exec('BEGIN');
  upsertMessages(db, [messageOf(archiveRow({ id: 10, text: '请报送安全报表', media_json: image, mentions_json: '' }), spot)], { syncedAt: NOW });
  db.exec('COMMIT');
  const id = db.prepare('SELECT id FROM messages').get().id;
  const stored = db.prepare('SELECT * FROM messages').get();
  assert.equal(stored.channel, 'wecom');
  assert.equal(stored.conv_id, convId);
  assert.equal(stored.ext_uid, `${ARCHIVE_ACCOUNT}/message_table/1`);
  assert.equal(stored.sender_id, senderId);
  assert.equal(stored.sent_at, 1795400000 * 1000);
  assert.equal(stored.archive_id, 10);
  assert.equal(stored.synced_at, NOW);
  assert.deepEqual(attachmentsOf(db, id), [
    { kind: 'image', filename: '现场.png', local_path: 'E:\\WXWork\\x\\Cache\\Image\\现场.png' },
    { kind: 'file', filename: '报表.xlsx', local_path: '' },
  ]);
  assert.deepEqual(found(db, '报送'), [id]);
  assert.deepEqual(found(db, '报表.xlsx'), [id]);
  assert.deepEqual(found(db, '张三'), [id]);
  assert.deepEqual(found(db, '安全生产群'), [id]);
  assert.ok(!JSON.stringify(stored).includes('HIDDEN'), 'the file id of the CDN reached the row');

  // The archive rewrote the row in place: a transcript came late and it was revoked afterwards; the row id it is known by changed in a re-import.
  db.exec('BEGIN');
  upsertMessages(db, [messageOf(archiveRow({ id: 10, is_revoked: 1, msg_type: 'revoked', text: '[已撤回消息]', media_json: image, voice_text: 'the words taken back' }), spot)], { syncedAt: NOW + 1 });
  db.exec('COMMIT');
  assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n, 1);
  assert.equal(db.prepare('SELECT is_revoked, text, archive_id, synced_at FROM messages').get().is_revoked, 1);
  assert.deepEqual(attachmentsOf(db, id), []);
  assert.deepEqual(found(db, '报送'), []);
  assert.deepEqual(found(db, 'taken'), []);
  assert.deepEqual(found(db, '撤回'), [id]);
});

test('written again, a message keeps the numbers of its attachments, whatever their number: a page that holds one still finds it', () => {
  const db = migrated();
  upsertConversations(db, [{ channel: 'wecom', extId: 'c7', type: 'group', title: '安全生产群', lastMsgAt: 0, updatedAt: NOW }]);
  const spot = { ...SPOT, convId: db.prepare("SELECT id FROM conversations WHERE ext_id = 'c7'").get().id, senderId: upsertPeople(db, [{ channel: 'wecom', extId: 'p1', name: '张三', isSelf: 0 }]).get('p1') };
  const picture = { kind: 'image', name: '现场.png', size: 10, md5: '1', local_path: 'E:\\WXWork\\x\\Cache\\Image\\现场.png' };
  // The same file before and after it was downloaded on this computer.
  const sheet = { kind: 'file', name: '报表.xlsx', size: 20, md5: '2' };
  const here = { ...sheet, local_path: 'E:\\WXWork\\x\\Cache\\File\\2026-02\\报表.xlsx' };
  const clip = { kind: 'video', name: '片段.mp4', size: 30, md5: '3' };
  const write = (archiveId, items, syncedAt) => {
    db.exec('BEGIN');
    upsertMessages(db, [messageOf(archiveRow({ id: archiveId, message_id: archiveId, media_json: JSON.stringify(items) }), spot)], { syncedAt });
    db.exec('COMMIT');
  };
  const rows = () => plain(db.prepare('SELECT message_id, id, filename, local_path FROM attachments ORDER BY message_id, id').all());
  // Two messages, the first with two attachments and the second with one.
  write(10, [picture, sheet], NOW);
  write(11, [picture], NOW);
  const first = rows();
  assert.deepEqual(
    first.map((row) => [row.message_id, row.id, row.filename]),
    [
      [1, 1, '现场.png'],
      [1, 2, '报表.xlsx'],
      [2, 3, '现场.png'],
    ],
  );
  // Written again as each is, as the look behind the cursor does: the numbers stay.
  write(10, [picture, sheet], NOW + 1);
  write(11, [picture], NOW + 1);
  assert.deepEqual(rows(), first);
  // The file is downloaded on this computer meanwhile: under the same number, and now with its place.
  write(10, [picture, here], NOW + 2);
  assert.deepEqual(
    rows().map((row) => [row.id, row.filename, row.local_path]),
    [
      [1, '现场.png', 'E:\\WXWork\\x\\Cache\\Image\\现场.png'],
      [2, '报表.xlsx', 'E:\\WXWork\\x\\Cache\\File\\2026-02\\报表.xlsx'],
      [3, '现场.png', 'E:\\WXWork\\x\\Cache\\Image\\现场.png'],
    ],
  );
  // The archive finds a third of the first message: one number more, the rest where they were.
  write(10, [picture, here, clip], NOW + 3);
  assert.deepEqual(
    rows().map((row) => [row.message_id, row.id, row.filename]),
    [
      [1, 1, '现场.png'],
      [1, 2, '报表.xlsx'],
      [1, 4, '片段.mp4'],
      [2, 3, '现场.png'],
    ],
  );
  // The first message is left with its picture alone, and the second loses its: the numbers gone are not used again for others.
  write(10, [picture], NOW + 4);
  write(11, [], NOW + 4);
  assert.deepEqual(
    rows().map((row) => [row.message_id, row.id, row.filename]),
    [[1, 1, '现场.png']],
  );
});

test('the key is the account, the source table and the message id: the same message id in another table is another message', () => {
  const db = migrated();
  const convId = upsertConversations(db, [{ channel: 'wecom', extId: 'c7', type: 'group', title: '群', lastMsgAt: 0, updatedAt: NOW }]).get('c7');
  db.exec('BEGIN');
  upsertMessages(
    db,
    [
      // A sender the archive's table does not know: nobody, not a broken reference.
      messageOf(archiveRow({ id: 10, message_id: 5, text: 'big table' }), { ...SPOT, convId, senderId: null }),
      messageOf(archiveRow({ id: 11, message_id: 5, source_table: 'message_small_table', text: 'small table' }), { ...SPOT, convId, senderId: null }),
    ],
    { syncedAt: NOW },
  );
  db.exec('COMMIT');
  assert.deepEqual(plain(db.prepare('SELECT sender_id, ext_uid FROM messages ORDER BY id').all()), [
    { sender_id: null, ext_uid: `${ARCHIVE_ACCOUNT}/message_table/5` },
    { sender_id: null, ext_uid: `${ARCHIVE_ACCOUNT}/message_small_table/5` },
  ]);
});

test('the state of a channel is read as it was written; a channel never written of is idle', () => {
  const db = migrated();
  assert.deepEqual(readSyncState(db, 'wecom'), { channel: 'wecom', cursor: {}, lastRunAt: 0, lastOkAt: 0, lastError: '', status: 'idle', progress: 0, detail: {} });
  writeSyncState(db, 'wecom', { status: 'running', lastRunAt: NOW, cursor: { lastId: 5000 }, progress: 0.5 });
  assert.deepEqual(readSyncState(db, 'wecom'), { channel: 'wecom', cursor: { lastId: 5000 }, lastRunAt: NOW, lastOkAt: 0, lastError: '', status: 'running', progress: 0.5, detail: {} });
  writeSyncState(db, 'wecom', { status: 'ok', lastOkAt: NOW + 1, detail: { messages: 227379 }, progress: 1 });
  const state = readSyncState(db, 'wecom');
  assert.equal(state.status, 'ok');
  assert.deepEqual(state.cursor, { lastId: 5000 });
  assert.deepEqual(state.detail, { messages: 227379 });
  assert.equal(state.lastRunAt, NOW);
  assert.equal(readSyncState(db, 'mail').status, 'idle');
});

test('a conversation keeps the name it has when a later write brings none, as a contact does', () => {
  const db = migrated();
  // Named by what its messages say; the archive's table then learns of it with no name of its own.
  upsertConversations(db, [{ channel: 'wecom', extId: 'c1', type: 'group', title: '只在消息上的群名', lastMsgAt: 0, updatedAt: NOW }]);
  upsertConversations(db, [{ channel: 'wecom', extId: 'c1', type: 'group', title: '', lastMsgAt: 0, updatedAt: NOW + 1 }]);
  assert.equal(db.prepare('SELECT title, updated_at FROM conversations').get().title, '只在消息上的群名');
  // A name is replaced by another name.
  upsertConversations(db, [{ channel: 'wecom', extId: 'c1', type: 'group', title: '正式群名', lastMsgAt: 0, updatedAt: NOW + 2 }]);
  assert.equal(db.prepare('SELECT title FROM conversations').get().title, '正式群名');
});

test('a row that names no channel is refused, not taken for the channel made first; two channels may share an external id', () => {
  const db = migrated();
  assert.throws(() => upsertConversations(db, [{ extId: 'c1', type: 'group', title: '', lastMsgAt: 0, updatedAt: NOW }]), /names its channel/);
  assert.throws(() => upsertPeople(db, [{ extId: 'p1', name: '张三' }]), /names its channel/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM conversations').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM people').get().n, 0);
  // The same id in two channels is two rows, each written under its own channel.
  upsertPeople(db, [
    { channel: 'wecom', extId: 'p1', name: '张三' },
    { channel: 'qmx', extId: 'p1', name: '张三（密信）', dept: '办公室' },
  ]);
  upsertConversations(db, [
    { channel: 'wecom', extId: 'c1', type: 'group', title: '', lastMsgAt: 0, updatedAt: NOW },
    { channel: 'qmx', extId: 'c1', type: 'group', title: '', lastMsgAt: 0, updatedAt: NOW },
  ]);
  assert.deepEqual(plain(db.prepare('SELECT channel, ext_id, name, dept FROM people ORDER BY id').all()), [
    { channel: 'wecom', ext_id: 'p1', name: '张三', dept: '' },
    { channel: 'qmx', ext_id: 'p1', name: '张三（密信）', dept: '办公室' },
  ]);
  assert.deepEqual(db.prepare('SELECT channel FROM conversations ORDER BY id').all().map((row) => row.channel), ['wecom', 'qmx']);
});

test('the floor under what is new in a conversation is written as the conversation is made, and a later write does not move it', () => {
  const db = migrated();
  upsertConversations(db, [{ channel: 'qmx', extId: 'c1', type: 'single', title: '', lastMsgAt: 0, updatedAt: NOW, newSince: 1796800000000 }]);
  // A write that brings no floor, or a lower one, leaves what is there.
  upsertConversations(db, [{ channel: 'qmx', extId: 'c1', type: 'single', title: '李四', lastMsgAt: 5, updatedAt: NOW + 1, newSince: 0 }]);
  assert.equal(db.prepare("SELECT new_since FROM conversations WHERE ext_id = 'c1'").get().new_since, 1796800000000);
  // A conversation written without a floor has none.
  upsertConversations(db, [{ channel: 'wecom', extId: 'c2', type: 'group', title: '', lastMsgAt: 0, updatedAt: NOW }]);
  assert.equal(db.prepare("SELECT new_since FROM conversations WHERE ext_id = 'c2'").get().new_since, 0);
});

test('a transaction takes the write first and holds it: while it is open nothing else writes, and what it wrote is there for every connection once it is over', () => {
  const file = freshDbFile(path.join(fixture('sync-store-transaction'), 'gzt.db'));
  const db = openDatabase(file);
  migrate(db);
  // Another connection that gives up on a lock at once, as the thread of the other channel would not.
  const other = openThreadConnection(file);
  other.exec('pragma busy_timeout = 0');
  try {
    let meanwhile = 'not tried';
    const out = inTransaction(db, () => {
      // A read first and the write after, as a batch of a sync may do.
      db.prepare('SELECT count(*) AS n FROM people').get();
      upsertPeople(db, [{ channel: 'wecom', extId: 'p1', name: '张三', dept: '', isSelf: 0 }]);
      try {
        other.exec('BEGIN IMMEDIATE');
        other.exec('ROLLBACK');
        meanwhile = 'took the write';
      } catch (err) {
        meanwhile = err.message;
      }
      return 'what the work gave';
    });
    assert.equal(out, 'what the work gave', 'what the work gave is what the transaction gives');
    assert.equal(meanwhile, 'database is locked');
    assert.equal(other.prepare("SELECT name FROM people WHERE channel = 'wecom' AND ext_id = 'p1'").get().name, '张三');
  } finally {
    other.close();
    db.close();
  }
});

test('when the work of a transaction fails, nothing of it stays, the one who called hears of the failure itself, and the write is let go', () => {
  const file = freshDbFile(path.join(fixture('sync-store-transaction-failed'), 'gzt.db'));
  const db = openDatabase(file);
  migrate(db);
  const other = openThreadConnection(file);
  other.exec('pragma busy_timeout = 0');
  try {
    const failure = new Error('the work failed');
    assert.throws(
      () =>
        inTransaction(db, () => {
          upsertPeople(db, [{ channel: 'wecom', extId: 'p1', name: '张三', dept: '', isSelf: 0 }]);
          throw failure;
        }),
      (err) => err === failure,
    );
    assert.equal(db.prepare("SELECT count(*) AS n FROM people WHERE ext_id = 'p1'").get().n, 0, 'nothing of it stays');
    // The write is let go: another connection takes it at once.
    other.exec('BEGIN IMMEDIATE');
    other.exec('ROLLBACK');
    // And the connection is none the worse: the next transaction goes through.
    inTransaction(db, () => upsertPeople(db, [{ channel: 'wecom', extId: 'p2', name: '李四', dept: '', isSelf: 0 }]));
    assert.equal(other.prepare("SELECT count(*) AS n FROM people WHERE ext_id = 'p2'").get().n, 1);
  } finally {
    other.close();
    db.close();
  }
});
test('a contact’s department is brought by a write that has one and kept by a write that has none', () => {
  const db = migrated();
  const [id] = upsertPeople(db, [{ channel: 'qmx', extId: 'p1', name: '张三', dept: '', isSelf: 0 }]).values();
  upsertPeople(db, [{ channel: 'qmx', extId: 'p1', name: '张三', dept: '办公室', isSelf: 0 }]);
  assert.equal(db.prepare('SELECT dept FROM people WHERE id = ?').get(id).dept, '办公室', 'written once without one, it is brought by the next write');
  upsertPeople(db, [{ channel: 'qmx', extId: 'p1', name: '', dept: '', isSelf: 0 }]);
  assert.equal(db.prepare('SELECT dept FROM people WHERE id = ?').get(id).dept, '办公室', 'a write that says no department does not wipe it');
  upsertPeople(db, [{ channel: 'qmx', extId: 'p1', name: '张三', dept: '网络部', isSelf: 0 }]);
  assert.equal(db.prepare('SELECT dept FROM people WHERE id = ?').get(id).dept, '网络部', 'and one that names another brings it');
});
test('a message given another key keeps its id and all else; a key that another row of the channel has, or a channel that is not its own, changes nothing; the key is asked of the channel alone', () => {
  const db = migrated();
  upsertConversations(db, [{ channel: 'wecom', extId: 'c7', type: 'group', title: '安全生产群', lastMsgAt: 0, updatedAt: NOW }]);
  const spot = { ...SPOT, convId: db.prepare("SELECT id FROM conversations WHERE ext_id = 'c7'").get().id, senderId: upsertPeople(db, [{ channel: 'wecom', extId: 'p1', name: '张三', isSelf: 0 }]).get('p1') };
  db.exec('BEGIN');
  upsertMessages(db, [messageOf(archiveRow({ id: 10, message_id: 1, text: '请报送安全报表' }), spot), messageOf(archiveRow({ id: 11, message_id: 2, text: '收到' }), spot)], { syncedAt: NOW });
  db.exec('COMMIT');
  const first = `${ARCHIVE_ACCOUNT}/message_table/1`;
  const second = `${ARCHIVE_ACCOUNT}/message_table/2`;
  const before = plain(db.prepare('SELECT * FROM messages WHERE ext_uid = ?').get(first));
  inTransaction(db, () => {
    rekeyMessage(db, { id: before.id, channel: 'qmx', key: 'of-no-channel' });
    rekeyMessage(db, { id: before.id, channel: 'wecom', key: second });
  });
  assert.deepEqual(plain(db.prepare('SELECT * FROM messages WHERE id = ?').get(before.id)), before, 'another channel does not reach the row, and the key another row has is not taken');
  inTransaction(db, () => rekeyMessage(db, { id: before.id, channel: 'wecom', key: 'own-1-brought-up-to-date' }));
  const after = plain(db.prepare('SELECT * FROM messages WHERE id = ?').get(before.id));
  assert.deepEqual({ ...after, ext_uid: first }, before, 'the key and nothing else');
  assert.deepEqual(found(db, '报送'), [before.id], 'the index stays with the row');
  // The key is asked of this channel alone: another channel may have a row under the same key.
  upsertConversations(db, [{ channel: 'qmx', extId: 'c7', type: 'group', title: '一组', lastMsgAt: 0, updatedAt: NOW }]);
  db.prepare("INSERT INTO messages (channel, conv_id, ext_uid, sent_at, type, text, synced_at) VALUES ('qmx', ?, 'a-key-of-the-other-channel', 5, 'text', '别的那一路的同一把钥匙', ?)").run(db.prepare("SELECT id FROM conversations WHERE channel = 'qmx'").get().id, NOW);
  inTransaction(db, () => rekeyMessage(db, { id: before.id, channel: 'wecom', key: 'a-key-of-the-other-channel' }));
  assert.deepEqual(plain(db.prepare('SELECT channel, ext_uid FROM messages ORDER BY id').all()), [
    { channel: 'wecom', ext_uid: 'a-key-of-the-other-channel' },
    { channel: 'wecom', ext_uid: second },
    { channel: 'qmx', ext_uid: 'a-key-of-the-other-channel' },
  ], 'each channel has its own keys');
  // Written again under the key it has now, it is the same row.
  db.exec('BEGIN');
  upsertMessages(db, [{ ...messageOf(archiveRow({ id: 10, message_id: 1, text: '改过的话' }), spot), extUid: 'a-key-of-the-other-channel' }], { syncedAt: NOW + 1 });
  db.exec('COMMIT');
  assert.deepEqual(plain(db.prepare('SELECT id, channel, ext_uid, text FROM messages ORDER BY id').all()), [
    { id: before.id, channel: 'wecom', ext_uid: 'a-key-of-the-other-channel', text: '改过的话' },
    { id: before.id + 1, channel: 'wecom', ext_uid: second, text: '收到' },
    { id: before.id + 2, channel: 'qmx', ext_uid: 'a-key-of-the-other-channel', text: '别的那一路的同一把钥匙' },
  ]);
});
