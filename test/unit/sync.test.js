import test from 'node:test';
import assert from 'node:assert/strict';
import { NEW_OF } from '../../src/server/read/counts.js';
import { markRead } from '../../src/server/read/conversations.js';
import { searchExpression } from '../../src/db/fts.js';
import { ArchiveSchemaError, openArchive } from '../../src/sync/wecom/archive.js';
import { MAP_VERSION } from '../../src/sync/wecom/map.js';
import { runWecomSync } from '../../src/sync/wecom/sync.js';
import { ARCHIVE_ACCOUNT, FIRST_SYNCED_AT, makeArchive } from '../helpers/archive.js';
import { migrated } from '../helpers.js';

const T0 = 1796300000000;
const LATE_POLL_MS = 300000;
const LATER = '2026-12-01 10:00:00';
const plain = (value) => JSON.parse(JSON.stringify(value));

/**
 * An archive to import from and a database to import into, with a clock the
 * test moves. `run` is one sync.
 */
function world(t, name) {
  const made = makeArchive(`sync-${name}`);
  t.after(() => made.db.close());
  const archive = openArchive(made.file);
  t.after(() => archive.close());
  const db = migrated();
  let clock = T0;
  const run = (options = {}) => runWecomSync({ db, archive, now: () => clock, latePollMs: LATE_POLL_MS, ...options });
  const count = (table) => Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n);
  const message = (n) => plain(db.prepare('SELECT * FROM messages WHERE ext_uid = ?').get(`${ARCHIVE_ACCOUNT}/message_table/${n}`));
  const found = (word) => {
    const expression = searchExpression(word);
    return expression === '' ? [] : db.prepare('SELECT rowid AS id FROM messages_fts WHERE messages_fts MATCH ?').all(expression).map((row) => row.id);
  };
  const talk = (n, fields) => {
    for (let i = 0; i < n; i += 1) made.addMessage({ text: `消息 ${made.rows.length + 1}，请查收`, ...fields });
  };
  return { made, archive, db, run, count, message, found, talk, later(ms) { clock += ms; } };
}

test('the first run brings everything in, and the next one finds nothing new', async (t) => {
  const w = world(t, 'first');
  w.made.addUser({ user_id: 10001, name: '张三' });
  w.made.addUser({ user_id: ARCHIVE_ACCOUNT, name: '林远' });
  w.made.addUser({ user_id: 30003, name: '从没发过消息' });
  w.made.addConversation({ conversation_id: 'R:1001', conv_type: 'room', name: '安全生产群' });
  w.made.addConversation({ conversation_id: 'S:1_2', conv_type: 'single', name: '没有消息的单聊' });
  w.talk(5, { sender_id: 10001, sender_name: '快照张三' });

  const first = await w.run();
  assert.equal(first.written, 5);
  assert.equal(first.caughtUp, true);
  assert.equal(w.count('messages'), 5);
  assert.equal(w.count('attachments'), 0);
  // The two conversations of the table: the one with messages and the one without.
  assert.equal(w.count('conversations'), 2);
  assert.equal(w.count('people'), 3);
  // A name comes from the table first, from the message only when the table has none.
  assert.equal(w.message(1).sender_name, '张三');
  const room = plain(w.db.prepare("SELECT type, title, last_msg_at FROM conversations WHERE ext_id = ?").get(`${ARCHIVE_ACCOUNT}:R:1001`));
  assert.equal(room.type, 'group');
  assert.equal(room.title, '安全生产群');
  assert.equal(room.last_msg_at, w.made.rows[4].send_time * 1000);
  assert.deepEqual(w.found('查收').sort(), [1, 2, 3, 4, 5]);
  const state = plain(w.db.prepare("SELECT cursor, status, detail FROM sync_state WHERE channel = 'wecom'").get());
  assert.equal(JSON.parse(state.cursor).lastId, 5);
  assert.deepEqual(JSON.parse(state.detail), { messages: 5, conversations: 2, archiveSyncedAt: FIRST_SYNCED_AT });

  const second = await w.run();
  assert.equal(second.written, 0);
  assert.equal(second.lateScanned, 0);
  assert.equal(w.count('messages'), 5);
});

test('rows that came in since are brought over a batch at a time, and the progress says how far it got', async (t) => {
  const w = world(t, 'new');
  w.talk(5);
  await w.run();
  w.talk(3);
  w.later(60000);
  const progress = [];
  const result = await w.run({ batchRows: 2, onProgress: (p) => progress.push(p) });
  assert.equal(result.written, 3);
  assert.equal(result.caughtUp, true);
  assert.deepEqual(progress, [
    { done: 7, total: 8 },
    { done: 8, total: 8 },
  ]);
  assert.equal(w.count('messages'), 8);
  assert.equal(JSON.parse(w.db.prepare("SELECT cursor FROM sync_state WHERE channel = 'wecom'").get().cursor).lastId, 8);
});

test('a transcript that came late and a message revoked afterwards are applied when their turn comes', async (t) => {
  const w = world(t, 'late');
  w.talk(5, { msg_type: 'voice', text: '[语音 3s]', media_json: JSON.stringify([{ kind: 'voice', size: 9, duration: 3, md5: '1', name: 'v.silk', local_path: 'E:\\WXWork\\x\\Cache\\Voice\\v.silk' }]) });
  await w.run();
  w.made.touch(2, { voice_text: '明天九点开会', synced_at: LATER });
  w.made.touch(4, { revoke: true, synced_at: LATER });
  // Not due yet: nothing is looked for.
  const early = await w.run();
  assert.equal(early.lateScanned, 0);
  assert.equal(w.message(4).is_revoked, 0);

  w.later(LATE_POLL_MS + 1);
  // One row a page: the scan pages from the row after the one it wrote, and keeps looking from the same moment.
  const result = await w.run({ batchRows: 1 });
  assert.equal(result.lateScanned, 2);
  assert.equal(result.written, 2);
  assert.equal(w.message(2).text, '明天九点开会');
  assert.equal(w.message(4).is_revoked, 1);
  assert.equal(w.message(4).text, '[已撤回消息]');
  assert.equal(w.count('attachments'), 0);
  assert.deepEqual(w.found('开会'), [w.message(2).id]);
  assert.deepEqual(w.found('撤回'), [w.message(4).id]);
  // The next look starts from the latest moment this one saw.
  assert.equal(JSON.parse(w.db.prepare("SELECT cursor FROM sync_state WHERE channel = 'wecom'").get().cursor).lateSince, LATER);
  // Looked for again only when their turn comes again.
  const again = await w.run();
  assert.equal(again.lateScanned, 0);
});

test('a re-import of the archive moves every row to another id: nothing is doubled, the rows are followed, and what was read is read again by the new numbers', async (t) => {
  const w = world(t, 'reimport');
  w.talk(5);
  await w.run();
  // The owner had read the conversation up to its second row, by the old numbers.
  w.db.exec('UPDATE conversations SET read_seq = 2');
  w.made.reimport();
  // A re-import writes every row again under one moment, and it may still be going on when the workbench reads it.
  const stamp = stampOf(T0 + LATE_POLL_MS - 3000);
  w.made.db.prepare('UPDATE messages SET synced_at = ?').run(stamp);
  assert.equal(w.made.db.prepare('SELECT id FROM messages WHERE message_id = 1').get().id, 5, 'the first message now has the last id');
  // Found a minute later, with the five-minute look due: everything is read again, and the look is not added to it.
  w.later(LATE_POLL_MS + 1);
  const result = await w.run();
  assert.equal(w.count('messages'), 5);
  assert.equal(result.written, 5);
  assert.equal(result.lateScanned, 0, 'everything was read again: the look behind the cursor is not added to it');
  assert.equal(w.message(1).archive_id, 5);
  assert.equal(w.message(5).archive_id, 1);
  // The old numbers mean nothing now: everything there is taken as read up to its last row.
  assert.deepEqual(plain(w.db.prepare('SELECT read_seq FROM conversations').all()), [{ read_seq: 5 }]);
  const cursor = JSON.parse(w.db.prepare("SELECT cursor FROM sync_state WHERE channel = 'wecom'").get().cursor);
  assert.equal(cursor.sinceId, 5);
  assert.equal(cursor.lateSince, stamp, 'the next look behind the cursor starts from the last moment written');
  // The re-import went on after that, and took a row back under the same moment: taken at the next look, which takes what is equal to it while the moment is young.
  w.made.touch(2, { revoke: true, synced_at: stamp });
  w.later(LATE_POLL_MS);
  const look = await w.run();
  assert.equal(look.lateScanned, 5);
  assert.equal(w.message(4).is_revoked, 1);
  // And the next row is found as usual.
  w.made.addMessage({ text: '新的', synced_at: stampOf(T0 + 500000) });
  w.later(60000);
  assert.equal((await w.run()).written, 1);
});

test('stopped after one batch, it goes on from where it stopped and leaves nothing out or in twice', async (t) => {
  const w = world(t, 'resume');
  w.talk(5);
  const stopped = await w.run({ batchRows: 2, stopAfterBatches: 1 });
  assert.equal(stopped.caughtUp, false);
  assert.equal(stopped.written, 2);
  assert.equal(w.count('messages'), 2);
  assert.equal(JSON.parse(w.db.prepare("SELECT cursor FROM sync_state WHERE channel = 'wecom'").get().cursor).lastId, 2);
  const done = await w.run({ batchRows: 2 });
  assert.equal(done.caughtUp, true);
  assert.equal(done.written, 3);
  assert.equal(w.count('messages'), 5);
});

test('a changed archive stops the run before a row is written', async (t) => {
  const w = world(t, 'changed');
  w.talk(3);
  w.made.db.exec('ALTER TABLE messages RENAME COLUMN ocr_text TO ocr');
  await assert.rejects(w.run(), ArchiveSchemaError);
  assert.equal(w.count('messages'), 0);
  // And nothing else: the run is not even written down as begun.
  assert.equal(w.db.prepare('SELECT count(*) AS n FROM sync_state').get().n, 0);
  assert.equal(w.count('conversations'), 0);
  assert.equal(w.count('people'), 0);
});

test('names come from the tables first and from the message when the tables have nothing', async (t) => {
  const w = world(t, 'names');
  w.made.addUser({ user_id: 10001, name: '张三' });
  w.made.addConversation({ conversation_id: 'R:1001', conv_type: 'room', name: '正式群名' });
  w.made.addMessage({ text: '一', sender_id: 10001, sender_name: '快照张三' });
  // A sender the table does not know, one with no name at all, and a conversation the table does not know.
  w.made.addMessage({ text: '二', sender_id: 20002, sender_name: '快照李四', conversation_id: 'R:2', conversation_name: '只在消息上的群名' });
  w.made.addMessage({ text: '三', sender_id: 20003, conversation_id: 'Y:9', conversation_name: '应用通知', msg_type: 'card' });
  await w.run();
  assert.equal(w.message(1).sender_name, '张三');
  assert.equal(w.message(2).sender_name, '快照李四');
  assert.equal(w.message(3).sender_name, '');
  const title = (ext) => plain(w.db.prepare('SELECT type, title FROM conversations WHERE ext_id = ?').get(ext));
  assert.deepEqual(title(`${ARCHIVE_ACCOUNT}:R:1001`), { type: 'group', title: '正式群名' });
  assert.deepEqual(title(`${ARCHIVE_ACCOUNT}:R:2`), { type: 'group', title: '只在消息上的群名' });
  assert.deepEqual(title(`${ARCHIVE_ACCOUNT}:Y:9`), { type: 'app', title: '应用通知' });
  // Three senders and the owner, if the owner is among the contacts: here only those who sent.
  assert.equal(w.count('people'), 3);
});

test('when the tables change, the names are read again', async (t) => {
  const w = world(t, 'rename');
  w.made.addUser({ user_id: 10001, name: '张三' });
  w.talk(1, { sender_id: 10001 });
  await w.run();
  w.made.addUser({ user_id: 10001, name: '张三丰', updated_at: LATER });
  w.talk(1, { sender_id: 10001 });
  w.later(60000);
  await w.run();
  assert.equal(w.db.prepare('SELECT name FROM people WHERE ext_id = ?').get(`${ARCHIVE_ACCOUNT}:10001`).name, '张三丰');
  // What was written before keeps the name it was written with; what comes now has the new one.
  assert.equal(w.message(1).sender_name, '张三');
  assert.equal(w.message(2).sender_name, '张三丰');
});

test('when the thread is stopped between two batches, the next run goes on from the rows that were written', async (t) => {
  const w = world(t, 'killed');
  w.talk(5);
  // The progress report is where a thread can be stopped: by the watchdog, by the memory limit, by a shutdown.
  const stopped = await w.run({ batchRows: 2, onProgress: () => { throw new Error('stopped between two batches'); } }).catch((err) => err);
  assert.equal(stopped.message, 'stopped between two batches');
  assert.equal(w.count('messages'), 2);
  assert.equal(JSON.parse(w.db.prepare("SELECT cursor FROM sync_state WHERE channel = 'wecom'").get().cursor).lastId, 2);
  const done = await w.run({ batchRows: 2 });
  assert.equal(done.written, 3);
  assert.equal(w.count('messages'), 5);
});

test('once the first run has caught up, every conversation counts as read up to there; rows that come later are what is new, and the run says which conversations they went to', async (t) => {
  const w = world(t, 'water');
  w.made.addConversation({ conversation_id: 'S:1_2', conv_type: 'single', name: '没有消息的单聊' });
  w.talk(3, { conversation_id: 'R:1001' });
  const cursor = () => JSON.parse(w.db.prepare("SELECT cursor FROM sync_state WHERE channel = 'wecom'").get().cursor);
  const readTo = () => plain(w.db.prepare('SELECT id, read_seq FROM conversations ORDER BY id').all());
  await w.run();
  assert.deepEqual(readTo().map((c) => c.read_seq), [3, 3]);
  assert.equal(cursor().sinceId, 3);
  assert.equal(cursor().mapVersion, MAP_VERSION);

  w.made.addMessage({ text: '群里新来的', conversation_id: 'R:1001' });
  w.made.addMessage({ text: '单聊新来的', conversation_id: `S:${ARCHIVE_ACCOUNT}_70001`, sender_id: 70001 });
  w.made.addMessage({ text: '群里又一条', conversation_id: 'R:1001' });
  const second = await w.run();
  assert.equal(second.written, 3);
  // The two conversations the rows went to, each named once; nothing was read in the meantime.
  const idOf = (ext) => w.db.prepare('SELECT id FROM conversations WHERE ext_id = ?').get(`${ARCHIVE_ACCOUNT}:${ext}`).id;
  assert.deepEqual([...second.conversations].sort(), [idOf('R:1001'), idOf(`S:${ARCHIVE_ACCOUNT}_70001`)].sort());
  assert.deepEqual(readTo(), [
    { id: 1, read_seq: 3 },
    { id: 2, read_seq: 3 },
    // A conversation that began after the installation: everything in it is new.
    { id: 3, read_seq: 0 },
  ]);
  assert.equal(cursor().sinceId, 3, 'the moment of installation does not move');

  // A row a batch: the conversation both rows went to is named once, not once for each batch.
  w.made.addMessage({ text: '第三批', conversation_id: 'R:1001' });
  w.made.addMessage({ text: '第四批', conversation_id: 'R:1001' });
  const third = await w.run({ batchRows: 1 });
  assert.equal(third.written, 2);
  assert.deepEqual(third.conversations, [idOf('R:1001')]);
});

test('a database that the first segment filled is brought up to date by one run, without doubling a row', async (t) => {
  const w = world(t, 'upgrade');
  const chat = `S:${ARCHIVE_ACCOUNT}_50001`;
  w.made.addMessage({ msg_type: 'image', text: '[图片]', ocr_text: '培训通知', conversation_id: chat, sender_id: 50001, sender_name: '快照名' });
  w.talk(2, { conversation_id: 'R:1001' });
  await w.run();
  // As the first segment left it: the cursor knows neither the version of the mapping nor the moment of installation;
  // the image has no text of its own; the chat has no one at the other end; nothing is read.
  const cursorOf = () => JSON.parse(w.db.prepare("SELECT cursor FROM sync_state WHERE channel = 'wecom'").get().cursor);
  const { mapVersion, sinceId, ...old } = cursorOf();
  w.db.prepare("UPDATE sync_state SET cursor = ? WHERE channel = 'wecom'").run(JSON.stringify(old));
  w.db.exec("UPDATE messages SET meta_json = '{}'");
  w.db.exec('UPDATE conversations SET peer_id = NULL, read_seq = 0');
  const before = w.count('messages');
  // Late enough for the look behind the cursor to be due: it must not add to the reading of everything.
  w.later(LATE_POLL_MS + 1);
  const result = await w.run();
  assert.equal(result.written, before, 'the whole archive is read again');
  assert.equal(result.lateScanned, 0);
  assert.equal(w.count('messages'), before);
  assert.deepEqual(JSON.parse(w.message(1).meta_json), { ocr: '培训通知' });
  const peer = w.db.prepare('SELECT name FROM people WHERE id = (SELECT peer_id FROM conversations WHERE ext_id = ?)').get(`${ARCHIVE_ACCOUNT}:${chat}`);
  assert.equal(peer.name, '快照名');
  assert.deepEqual(plain(w.db.prepare('SELECT read_seq FROM conversations ORDER BY id').all()), [{ read_seq: before }, { read_seq: before }]);
  assert.equal(cursorOf().sinceId, before);
  assert.equal(cursorOf().mapVersion, MAP_VERSION);
});

test('when the mapping is not the one the rows were written with, the archive is read again from the first row and every row is rewritten in place; where a conversation was read to is not touched', async (t) => {
  const w = world(t, 'remap');
  w.talk(4, { conversation_id: 'R:1001' });
  await w.run();
  w.db.exec('UPDATE conversations SET read_seq = 1');
  w.db.exec("UPDATE messages SET meta_json = '{\"old\": 1}' WHERE id = 1");
  const cursorOf = () => JSON.parse(w.db.prepare("SELECT cursor FROM sync_state WHERE channel = 'wecom'").get().cursor);
  const { mapVersion, ...older } = cursorOf();
  w.db.prepare("UPDATE sync_state SET cursor = ? WHERE channel = 'wecom'").run(JSON.stringify(older));
  w.later(60000);
  const again = await w.run();
  assert.equal(again.written, 4);
  assert.equal(again.lateScanned, 0);
  assert.equal(w.count('messages'), 4);
  assert.deepEqual(JSON.parse(w.message(1).meta_json), {});
  assert.deepEqual(plain(w.db.prepare('SELECT read_seq FROM conversations').all()), [{ read_seq: 1 }]);
  assert.equal(cursorOf().mapVersion, MAP_VERSION);
  // Every row was read in this run, so the look behind the cursor counts as done at this moment.
  assert.equal(cursorOf().lateCheckedAt, T0 + 60000);
  // And nothing is done twice.
  const idle = await w.run();
  assert.equal(idle.written, 0);
  assert.equal(idle.lateScanned, 0);
});

test('a reading of everything that is cut short is begun again by the next run, not gone on with', async (t) => {
  const w = world(t, 'remap-cut');
  w.talk(5, { conversation_id: 'R:1001' });
  await w.run();
  const cursorOf = () => JSON.parse(w.db.prepare("SELECT cursor FROM sync_state WHERE channel = 'wecom'").get().cursor);
  const { mapVersion, ...older } = cursorOf();
  w.db.prepare("UPDATE sync_state SET cursor = ? WHERE channel = 'wecom'").run(JSON.stringify(older));
  const cut = await w.run({ batchRows: 2, stopAfterBatches: 1 });
  assert.equal(cut.caughtUp, false);
  assert.equal(cut.written, 2);
  assert.equal(cursorOf().mapVersion, undefined, 'the rows behind where it stopped are still as the old mapping made them');
  const done = await w.run({ batchRows: 2 });
  assert.equal(done.written, 5, 'from the first row again');
  assert.equal(w.count('messages'), 5);
  assert.equal(cursorOf().mapVersion, MAP_VERSION);
});

test('what the owner read while the first import was still going is not undone when the import catches up', async (t) => {
  const w = world(t, 'read-early');
  w.talk(5, { conversation_id: 'R:1001' });
  const stopped = await w.run({ batchRows: 2, stopAfterBatches: 1 });
  assert.equal(stopped.caughtUp, false);
  // Two rows are in, and the owner has read the conversation up to them.
  w.db.exec('UPDATE conversations SET read_seq = 2');
  await w.run({ batchRows: 2 });
  assert.deepEqual(plain(w.db.prepare('SELECT read_seq FROM conversations').all()), [{ read_seq: 2 }]);
  assert.equal(JSON.parse(w.db.prepare("SELECT cursor FROM sync_state WHERE channel = 'wecom'").get().cursor).sinceId, 5);
});

test('a run that touched more than a hundred conversations names a hundred of them', async (t) => {
  const w = world(t, 'many');
  for (let i = 0; i < 103; i += 1) w.made.addMessage({ text: `消息 ${i}`, conversation_id: `R:${1000 + i}` });
  const result = await w.run();
  assert.equal(result.conversations.length, 100);
  assert.equal(new Set(result.conversations).size, 100);
  for (const id of result.conversations) assert.ok(id >= 1 && id <= 103);
});

test('a single chat makes a contact of whoever is at the other end, named from the table when it has them', async (t) => {
  const w = world(t, 'peer');
  w.made.addUser({ user_id: 60001, name: '李四' });
  // The owner wrote, and the other end has never sent anything.
  w.made.addMessage({ text: '在吗', sender_id: ARCHIVE_ACCOUNT, conversation_id: `S:${ARCHIVE_ACCOUNT}_60001` });
  // The other way round: the other end wrote, with a name only on the message.
  w.made.addMessage({ text: '在的', sender_id: 60002, sender_name: '快照王五', conversation_id: `S:60002_${ARCHIVE_ACCOUNT}` });
  await w.run();
  const chats = plain(w.db.prepare("SELECT c.ext_id, c.peer_id, p.name FROM conversations c LEFT JOIN people p ON p.id = c.peer_id ORDER BY c.id").all());
  // Each conversation names a contact that is there, and that contact has the name the table or the message gave.
  assert.deepEqual(
    chats.map((c) => [c.ext_id.endsWith(`_${ARCHIVE_ACCOUNT}`) ? 'theirs-first' : 'mine-first', c.peer_id !== null, c.name]),
    [
      ['mine-first', true, '李四'],
      ['theirs-first', true, '快照王五'],
    ],
  );
  assert.equal(w.count('people'), 3, 'the owner and the two at the other ends');
});

/** A moment as the archive stamps its rows: this machine's local time, to the second. */
const stampOf = (ms) => {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

test('a transcript or a revocation that the archive writes in the same run as a new message is applied too: one run stamps everything it writes with one moment', async (t) => {
  const w = world(t, 'same-run');
  w.talk(5);
  await w.run();
  // One run of the archive's own sync: two rows more, a transcript on row 2 and a revocation of row 4, all with one stamp.
  w.talk(2, { synced_at: LATER });
  w.made.touch(2, { voice_text: '明天九点开会', synced_at: LATER });
  w.made.touch(4, { revoke: true, synced_at: LATER });
  const second = await w.run();
  assert.equal(second.written, 2, 'the new rows come in at once');
  assert.equal(w.message(4).is_revoked, 0, 'and the rest waits for its turn');
  w.later(LATE_POLL_MS + 1);
  const third = await w.run();
  assert.equal(w.message(2).text, '明天九点开会');
  assert.equal(w.message(4).is_revoked, 1);
  assert.equal(w.message(4).text, '[已撤回消息]');
  assert.equal(third.lateScanned, 4, 'the two rows that changed, and the two new ones looked at again with them');
});

test('a stamp young enough for the archive to be still writing under it is looked at again, equal to it; once it is old it is not', async (t) => {
  const w = world(t, 'young');
  // The workbench read the archive while the archive's own run was going on: five rows stamped five seconds ago.
  const stamp = stampOf(T0 - 5000);
  w.talk(5, { synced_at: stamp });
  // Read while the archive's run may still be going on: what is equal to the moment is not looked at yet, only after it.
  assert.equal((await w.run()).lateScanned, 0);
  // That run went on after the workbench read it, and took a row back under the same stamp.
  w.made.touch(4, { revoke: true, synced_at: stamp });
  w.later(LATE_POLL_MS + 1);
  // Five minutes after the stamp: still young, so what is equal to it is looked at.
  assert.equal((await w.run()).lateScanned, 5);
  assert.equal(w.message(4).is_revoked, 1, 'what is equal to the stamp is looked at, not only what is after it');
  // Ten minutes after it, just short: the stamp was young when the last look ended, so there is one look more; and it is old when this one ends.
  w.later(LATE_POLL_MS);
  assert.equal((await w.run()).lateScanned, 5);
  // From now on only what is after the stamp is looked at, and nothing is.
  w.later(LATE_POLL_MS);
  assert.equal((await w.run()).lateScanned, 0);
});

test('a look behind the cursor that is cut short goes on from where it stopped', async (t) => {
  const w = world(t, 'late-cut');
  w.talk(6);
  await w.run();
  // Every row written again: the whole table is to be looked at, two rows at a time.
  w.made.db.prepare('UPDATE messages SET synced_at = ?').run(LATER);
  w.later(LATE_POLL_MS + 1);
  // The thread is ended inside the look, after its first batch: the progress report is where that happens.
  const stopped = await w.run({ batchRows: 2, onProgress: () => { throw new Error('stopped inside the look'); } }).catch((err) => err);
  assert.equal(stopped.message, 'stopped inside the look');
  assert.equal(w.count('attachments'), 0);
  const kept = JSON.parse(w.db.prepare("SELECT cursor FROM sync_state WHERE channel = 'wecom'").get().cursor);
  assert.equal(kept.lateAfterId, 2, 'the look says how far it got');
  const done = await w.run({ batchRows: 2 });
  assert.equal(done.lateScanned, 4, 'the four rows that were not reached, not the six again');
  assert.equal(done.written, 4);
});

test('a re-import that leaves fewer rows than before does not hide the rows that come after it', async (t) => {
  const w = world(t, 'shrink');
  w.talk(10);
  await w.run();
  w.made.reimport();
  // Four of them are gone from the archive now, and its counter starts again from the last row left.
  w.made.db.exec('DELETE FROM messages WHERE id > 6');
  w.made.db.prepare("UPDATE sqlite_sequence SET seq = (SELECT max(id) FROM messages) WHERE name = 'messages'").run();
  w.made.db.prepare('UPDATE messages SET synced_at = ?').run(LATER);
  w.later(LATE_POLL_MS + 1);
  await w.run();
  assert.equal(w.count('messages'), 10, 'what was imported stays; nothing is doubled');
  // A new row takes an id below where the cursor was.
  w.made.addMessage({ text: '新来的一条' });
  assert.ok(w.made.db.prepare('SELECT max(id) AS id FROM messages').get().id <= 10);
  w.later(60000);
  const next = await w.run();
  assert.equal(next.written, 1, 'found by the minute poll, not only when the five-minute look is due');
  assert.equal(w.db.prepare("SELECT count(*) AS n FROM messages WHERE text = '新来的一条'").get().n, 1);
});

test('a conversation named only by what its messages say keeps that name when the name tables are read again', async (t) => {
  const w = world(t, 'snapshot-name');
  w.made.addMessage({ text: '一', conversation_id: 'R:2', conversation_name: '只在消息上的群名' });
  await w.run();
  const title = () => w.db.prepare('SELECT title FROM conversations WHERE ext_id = ?').get(`${ARCHIVE_ACCOUNT}:R:2`).title;
  assert.equal(title(), '只在消息上的群名');
  // The archive's table learns of the conversation, with no name of its own, and something else in the tables changes.
  w.made.addConversation({ conversation_id: 'R:2', conv_type: 'room', name: '', remark: '' });
  w.made.addUser({ user_id: 1, name: '任何人', updated_at: LATER });
  w.later(60000);
  await w.run();
  assert.equal(title(), '只在消息上的群名');
});

/** The cursor of the WeCom channel as it is on record. */
const cursorIn = (w) => plain(JSON.parse(w.db.prepare("SELECT cursor FROM sync_state WHERE channel = 'wecom'").get().cursor));
/** Where each conversation is read to. */
const readMarks = (w) => plain(w.db.prepare('SELECT id, read_seq FROM conversations ORDER BY id').all());
/** Puts the cursor back as an earlier version of the workbench left it. */
const keepCursor = (w, cursor) => w.db.prepare("UPDATE sync_state SET cursor = ? WHERE channel = 'wecom'").run(JSON.stringify(cursor));

test('a run stopped while it brings in new rows is not taken by the next one for a re-import: it goes on from where it stopped, and nothing that was not read is taken as read', async (t) => {
  const w = world(t, 'cut-incremental');
  w.talk(5, { conversation_id: 'R:1001' });
  await w.run();
  w.talk(4, { conversation_id: 'R:1001' });
  w.later(60000);
  // Two of the four new rows are in when the thread is ended.
  const cut = await w.run({ batchRows: 2, stopAfterBatches: 1 });
  assert.equal(cut.caughtUp, false);
  assert.equal(cut.written, 2);
  assert.equal(cursorIn(w).lastId, 7);
  w.later(60000);
  const done = await w.run({ batchRows: 2 });
  assert.deepEqual([done.written, done.lateScanned], [2, 0], 'the two rows behind where it stopped, and nothing again');
  assert.deepEqual(readMarks(w), [{ id: 1, read_seq: 5 }], 'the four that came in are still what was not read');
  assert.equal(cursorIn(w).sinceId, 5, 'and the moment of installation has not moved');
});

test('a remap stopped after a batch is not taken by the run that begins it again for a re-import: where each conversation was read to is not touched', async (t) => {
  const w = world(t, 'remap-cut-read');
  w.talk(5, { conversation_id: 'R:1001' });
  await w.run();
  w.db.exec('UPDATE conversations SET read_seq = 3');
  const { mapVersion, ...older } = cursorIn(w);
  keepCursor(w, older);
  w.later(60000);
  const cut = await w.run({ batchRows: 2, stopAfterBatches: 1 });
  assert.equal(cut.caughtUp, false);
  const done = await w.run({ batchRows: 2 });
  assert.equal(done.written, 5, 'read again from the first row, as a remap that was cut short is');
  assert.deepEqual(readMarks(w), [{ id: 1, read_seq: 3 }], 'still read to the third row: not taken as read to the last');
  assert.equal(cursorIn(w).sinceId, 5);
});

test('a remap stopped after the names were read again and before its first row is not taken by the next run for a re-import either', async (t) => {
  const w = world(t, 'remap-cut-names');
  w.talk(5, { conversation_id: 'R:1001', sender_id: 10001 });
  await w.run();
  w.db.exec('UPDATE conversations SET read_seq = 3');
  const { mapVersion, ...older } = cursorIn(w);
  keepCursor(w, older);
  // Something in the tables changed: the names are read again before the first row.
  w.made.addUser({ user_id: 10001, name: '张三', updated_at: LATER });
  w.later(60000);
  // The thread is ended between the two: from there the archive says nothing of its rows.
  const stopping = new Proxy(w.archive, {
    get(target, prop) {
      if (prop === 'prepare') {
        return (sql) => {
          if (/WHERE id > \? ORDER BY id LIMIT \?/.test(sql)) throw new Error('stopped before the first row');
          return target.prepare(sql);
        };
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const stopped = await w.run({ archive: stopping }).catch((err) => err);
  assert.equal(stopped.message, 'stopped before the first row');
  assert.equal(w.db.prepare('SELECT name FROM people WHERE ext_id = ?').get(`${ARCHIVE_ACCOUNT}:10001`).name, '张三', 'the names were read again by then');
  const done = await w.run({ batchRows: 2 });
  assert.equal(done.written, 5);
  assert.deepEqual(readMarks(w), [{ id: 1, read_seq: 3 }]);
  assert.equal(cursorIn(w).mapVersion, MAP_VERSION);
});

test('the reading of everything after a re-import, cut short, is begun again by the next run; and what was read is set again only once it is complete', async (t) => {
  const w = world(t, 'reimport-cut');
  w.talk(5);
  await w.run();
  w.db.exec('UPDATE conversations SET read_seq = 2');
  w.made.reimport();
  w.made.db.prepare('UPDATE messages SET synced_at = ?').run(LATER);
  w.later(LATE_POLL_MS + 1);
  const cut = await w.run({ batchRows: 2, stopAfterBatches: 1 });
  assert.equal(cut.caughtUp, false);
  assert.deepEqual(readMarks(w), [{ id: 1, read_seq: 2 }], 'nothing is set while the reading is not complete');
  assert.equal(w.message(1).archive_id, 1, 'and the row that was not reached keeps the number it had');
  const done = await w.run({ batchRows: 2 });
  assert.equal(done.written, 5, 'from the first row again');
  assert.equal(w.message(1).archive_id, 5);
  assert.deepEqual(readMarks(w), [{ id: 1, read_seq: 5 }], 'the old numbers mean nothing now: everything there is taken as read up to the last row');
  assert.equal(cursorIn(w).sinceId, 5);
});

test('a re-import that leaves rows out: what is kept of them is no longer new by the number it had, and that number is free for a row still to come', async (t) => {
  const w = world(t, 'shrink-newest');
  const chat = `S:${ARCHIVE_ACCOUNT}_10001`;
  w.talk(10, { conversation_id: chat });
  await w.run();
  const [room] = w.db.prepare('SELECT id FROM conversations').all();
  const newCount = () => Number(w.db.prepare(`SELECT ${NEW_OF} AS n FROM conversations c WHERE c.id = ?`).get(room.id).n);
  // The archive is imported anew from five of the rows: the third is gone from the middle of it and the last four from the end, and its counter starts again from the last row left.
  w.made.rows.splice(2, 1);
  w.made.rows.splice(5);
  w.made.reimport();
  w.made.db.prepare('UPDATE messages SET synced_at = ?').run(LATER);
  w.later(LATE_POLL_MS + 1);
  const again = await w.run();
  assert.equal(again.caughtUp, true);
  assert.equal(w.count('messages'), 10, 'what was imported stays; nothing is doubled');
  // The five the archive still has, by their new numbers; the five it left out with none, from the end or from the middle.
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => w.message(n).archive_id), [5, 4, 0, 3, 2, 1, 0, 0, 0, 0]);
  assert.equal(newCount(), 0, 'nothing is new by the old numbers');
  // Reading the conversation takes it to the newest row there is, and not past the numbers that are to come.
  assert.equal(markRead(w.db, room.id, { seq: cursorIn(w).lastId, at: T0 + LATE_POLL_MS + 1 }).readSeq, 5);
  // A row comes in, under a number one of them had.
  w.made.addMessage({ text: '新来的一条', conversation_id: chat });
  w.later(60000);
  assert.equal((await w.run()).written, 1);
  assert.equal(w.message(11).archive_id, 6);
  assert.equal(newCount(), 1, 'and it is new');
});

test('a look behind the cursor takes what the archive had written when it began: what is written while it goes on is for the next look, and none of it is passed over', async (t) => {
  const w = world(t, 'late-going-on');
  w.talk(6);
  await w.run();
  // Every row written again under one moment: the whole table is to be looked at, two rows at a time.
  w.made.db.prepare('UPDATE messages SET synced_at = ?').run(LATER);
  w.later(LATE_POLL_MS + 1);
  // The look has read its first two rows when the archive's own run goes on: it takes the first row back under a later moment,
  // and writes the last row, not reached yet, again under one later still.
  let passed = 0;
  await w.run({
    batchRows: 2,
    onProgress: () => {
      passed += 1;
      if (passed > 1) return;
      w.made.touch(1, { revoke: true, synced_at: '2026-12-01 10:15:00' });
      w.made.touch(6, { voice_text: '明天九点开会', synced_at: '2026-12-01 10:30:00' });
    },
  });
  assert.deepEqual([w.message(1).is_revoked, w.message(6).text], [0, '消息 6，请查收'], 'what was written while the look went on is left for the next look');
  assert.equal(cursorIn(w).lateSince, LATER, 'and the look ended with the moment the archive had got to when it began');
  // So the next look takes both.
  w.later(LATE_POLL_MS + 1);
  const next = await w.run({ batchRows: 2 });
  assert.equal(next.lateScanned, 2);
  assert.deepEqual([w.message(1).is_revoked, w.message(6).text], [1, '明天九点开会']);
});

test('a look that goes on from where an earlier run stopped it ends with the moment the look began with: what was written behind where it stopped is looked for by the next one', async (t) => {
  const w = world(t, 'late-gone-on');
  w.talk(6);
  await w.run();
  w.made.db.prepare('UPDATE messages SET synced_at = ?').run(LATER);
  w.later(LATE_POLL_MS + 1);
  const stopped = await w.run({ batchRows: 2, onProgress: () => { throw new Error('stopped inside the look'); } }).catch((err) => err);
  assert.equal(stopped.message, 'stopped inside the look');
  // While the workbench is down, the archive takes the first row back, and a new row comes in under a moment later still.
  w.made.touch(1, { revoke: true, synced_at: '2026-12-01 10:15:00' });
  w.made.addMessage({ text: '新来的', synced_at: '2026-12-01 10:30:00' });
  w.later(60000);
  const goneOn = await w.run({ batchRows: 2 });
  assert.equal(w.count('messages'), 7, 'the new row came in by the minute poll');
  assert.equal(goneOn.lateScanned, 4, 'and the look went on from where it stopped: the four rows that were not reached');
  assert.equal(cursorIn(w).lateSince, LATER, 'not the moment of the row that came in meanwhile');
  w.later(LATE_POLL_MS + 1);
  await w.run({ batchRows: 2 });
  assert.equal(w.message(1).is_revoked, 1);
});

test('a look gone on with is followed by one more, equal to its last moment: the rows behind where the earlier run stopped were read before it stopped', async (t) => {
  const w = world(t, 'late-gone-on-young');
  // Five rows stamped five seconds ago: the run of the archive that wrote them may still be going on.
  const stamp = stampOf(T0 - 5000);
  w.talk(5, { synced_at: stamp });
  await w.run();
  w.later(LATE_POLL_MS + 1);
  // The look reads its first row, and the thread is stopped there.
  const stopped = await w.run({ batchRows: 1, onProgress: () => { throw new Error('stopped inside the look'); } }).catch((err) => err);
  assert.equal(stopped.message, 'stopped inside the look');
  // The archive's run, still going on, takes that row back under the same moment.
  w.made.touch(1, { revoke: true, synced_at: stamp });
  // The workbench is down for a while: by the next run the moment is old.
  w.later(LATE_POLL_MS * 4);
  const goneOn = await w.run({ batchRows: 1 });
  assert.equal(goneOn.lateScanned, 4, 'the four rows that were not reached');
  // The moment is old now, and yet the look that follows takes the rows that carry it again.
  w.later(LATE_POLL_MS + 1);
  const more = await w.run({ batchRows: 1 });
  assert.equal(more.lateScanned, 5);
  assert.equal(w.message(1).is_revoked, 1);
});

test('the name a contact is known by is not lost because the owner wrote to them first in the same batch', async (t) => {
  const w = world(t, 'peer-name');
  // The other end of the first chat is named only on their own message; the other end of the second is in the table.
  w.made.addUser({ user_id: 60002, name: '李四' });
  w.made.addUser({ user_id: 60003, name: '赵七' });
  w.made.addMessage({ text: '在吗', sender_id: ARCHIVE_ACCOUNT, conversation_id: `S:${ARCHIVE_ACCOUNT}_60001` });
  w.made.addMessage({ text: '在的', sender_id: 60001, sender_name: '快照王五', conversation_id: `S:${ARCHIVE_ACCOUNT}_60001` });
  w.made.addMessage({ text: '在吗', sender_id: ARCHIVE_ACCOUNT, conversation_id: `S:${ARCHIVE_ACCOUNT}_60002` });
  w.made.addMessage({ text: '在的', sender_id: 60002, sender_name: '快照李四', conversation_id: `S:${ARCHIVE_ACCOUNT}_60002` });
  // Someone who only spoke in a room, with another name on their message than in the table.
  w.made.addMessage({ text: '收到', sender_id: 60003, sender_name: '快照赵七', conversation_id: 'R:1001' });
  await w.run();
  const nameOf = (user) => w.db.prepare('SELECT name FROM people WHERE ext_id = ?').get(`${ARCHIVE_ACCOUNT}:${user}`).name;
  assert.equal(nameOf(60001), '快照王五', 'named by the message when the table has nothing');
  assert.equal(nameOf(60002), '李四', 'and by the table when it has them');
  assert.equal(nameOf(60003), '赵七', 'whoever speaks first');
});

test('a single chat the archive knows of before any message of it is here knows already who is at the other end', async (t) => {
  const w = world(t, 'peer-unspoken');
  w.made.addUser({ user_id: 70001, name: '赵六' });
  w.made.addConversation({ conversation_id: `S:${ARCHIVE_ACCOUNT}_70001`, conv_type: 'single', name: '' });
  w.made.addConversation({ conversation_id: `S:${ARCHIVE_ACCOUNT}_70002`, conv_type: 'single', name: '' });
  w.talk(1, { conversation_id: 'R:1001' });
  await w.run();
  const zhao = w.db.prepare('SELECT id FROM people WHERE ext_id = ?').get(`${ARCHIVE_ACCOUNT}:70001`).id;
  const peerOf = (chat) => w.db.prepare('SELECT peer_id FROM conversations WHERE ext_id = ?').get(`${ARCHIVE_ACCOUNT}:${chat}`).peer_id;
  assert.equal(peerOf(`S:${ARCHIVE_ACCOUNT}_70001`), zhao);
  assert.equal(peerOf(`S:${ARCHIVE_ACCOUNT}_70002`), null, 'one whose other end the table does not know has no one');
});
