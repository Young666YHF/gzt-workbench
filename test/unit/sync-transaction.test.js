import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { openDatabase, migrate, openThreadConnection } from '../../src/db/index.js';
import { openArchive } from '../../src/sync/wecom/archive.js';
import { runWecomSync } from '../../src/sync/wecom/sync.js';
import { openQmxArchive } from '../../src/sync/qmx/archive.js';
import { runQmxSync } from '../../src/sync/qmx/sync.js';
import { makeArchive } from '../helpers/archive.js';
import { makeQmxArchive } from '../helpers/qmx-archive.js';
import { fixture, freshDbFile, lockFileFromAnotherThread } from '../helpers.js';

/**
 * A sync is not the only one writing to the workbench's database: the thread
 * of the other channel writes to it too, and when the workbench starts both
 * set about their first run at the same moment. A run that finds the write
 * taken must wait for it, as long as its busy timeout says, and not fail at
 * once; and while one of its transactions is open, nothing else may commit.
 *
 * SQLite explains both. A write that comes after a read of the same
 * transaction is an upgrade of a read transaction, and for an upgrade it does
 * not wait: it answers "database is locked" at once while another connection
 * holds the write, and again when another connection has committed since the
 * read. The statements of a sync are made the first time they are wanted,
 * inside a transaction already begun, and making the two that write to the
 * full-text table reads the database; a batch reads the contacts it needs
 * before it writes. So a transaction of a sync takes the write first and
 * reads after.
 */

/** A workbench database in a file, as the threads write to it: the connection of the main thread, and the one a thread opens. */
function workbench(t, name) {
  const file = freshDbFile(path.join(fixture(`sync-transaction-${name}`), 'gzt.db'));
  const db = openDatabase(file);
  migrate(db);
  const thread = openThreadConnection(file);
  t.after(() => {
    thread.close();
    db.close();
  });
  return { file, db, thread };
}

/** An archive of WeCom with a group and three messages in it, opened as the thread opens it. */
function wecomArchive(t, name) {
  const made = makeArchive(name);
  made.addUser({ user_id: 10001, name: '张三' });
  made.addConversation({ conversation_id: 'R:1001', conv_type: 'room', name: '安全生产群' });
  for (let i = 0; i < 3; i += 1) made.addMessage({ text: `消息 ${i + 1}，请查收`, sender_id: 10001 });
  const archive = openArchive(made.file, { busyTimeoutMs: 15000 });
  t.after(() => {
    archive.close();
    made.db.close();
  });
  return archive;
}

/** An archive of QMX with a contact and three messages of his, opened as the thread opens it. */
function qmxArchive(t, name) {
  const made = makeQmxArchive(name);
  made.addPerson({ user_id: 'u-1001', name: '张三' });
  made.addConversation({ conversation_id: 'g-001', conversation_type: 3, name: '一组' });
  for (let i = 0; i < 3; i += 1) made.addMessage({ text: `第 ${i + 1} 句`, sender_id: 'u-1001' });
  const archive = openQmxArchive(made.file, { busyTimeoutMs: 15000 });
  t.after(() => {
    archive.close();
    made.db.close();
  });
  return archive;
}

/** How long the other connection keeps the write. The run reaches its first write within a few milliseconds. */
const HELD_MS = 800;

for (const [channel, archiveOf, runOf] of [
  ['WeCom', wecomArchive, runWecomSync],
  ['QMX', qmxArchive, runQmxSync],
]) {
  test(`a run of the ${channel} sync waits for another connection that is writing at that moment, and ends well`, async (t) => {
    const w = workbench(t, `waits-${channel}`);
    const archive = archiveOf(t, `sync-transaction-${channel}`);
    await lockFileFromAnotherThread(t, w.file, HELD_MS, 'write');

    const began = performance.now();
    const outcome = await runOf({ db: w.thread, archive });
    const took = performance.now() - began;

    assert.equal(outcome.written, 3);
    assert.ok(took >= HELD_MS / 2, `the run ended after ${Math.round(took)} ms, before the other connection let the write go: it did not wait`);
    assert.equal(w.db.prepare('SELECT count(*) AS n FROM messages').get().n, 3);
  });
}

test('while a transaction of the QMX sync is open, another connection cannot commit to the workbench’s database', async (t) => {
  const w = workbench(t, 'keeps-the-write');
  const made = makeQmxArchive('sync-transaction-keeps');
  t.after(() => made.db.close());
  // A private chat whose contact the archive's table knows: its batch reads the contacts before it writes.
  made.addPerson({ user_id: 'u-2002', name: '李四' });
  made.addConversation({ conversation_id: 'u-2002', conversation_type: 1, name: '李四' });
  made.addMessage({ text: '在吗', sender_id: 'u-2002', conversation_id: 'u-2002', conversation_type: 1 });
  const archive = openQmxArchive(made.file, { busyTimeoutMs: 15000 });
  t.after(() => archive.close());
  // Another connection that gives up on a lock at once, as the other channel's thread would not.
  const other = openThreadConnection(w.file);
  other.exec('pragma busy_timeout = 0');
  t.after(() => other.close());

  // Right after the read of the batch, before its write, the other connection tries to commit.
  let meanwhile = 'the read did not come';
  const prepare = w.thread.prepare.bind(w.thread);
  w.thread.prepare = (sql) => {
    const statement = prepare(sql);
    if (sql.includes('ext_id IN (')) {
      const all = statement.all.bind(statement);
      statement.all = (...args) => {
        const rows = all(...args);
        try {
          other.exec('BEGIN IMMEDIATE');
          other.prepare("INSERT INTO sync_state (channel, cursor) VALUES ('other', '{}')").run();
          other.exec('COMMIT');
          meanwhile = 'committed';
        } catch (err) {
          meanwhile = err.message;
        }
        return rows;
      };
    }
    return statement;
  };

  const outcome = await runQmxSync({ db: w.thread, archive });

  assert.equal(outcome.written, 1);
  assert.equal(meanwhile, 'database is locked');
  assert.equal(w.db.prepare("SELECT count(*) AS n FROM sync_state WHERE channel = 'other'").get().n, 0);
});
