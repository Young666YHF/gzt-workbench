import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { openDatabase, migrate } from '../../src/db/index.js';
import { createSession } from '../../src/server/auth/session.js';
import { SESSION_COOKIE } from '../../src/server/routes/auth.js';
import { createWecomSync, spawnWecomWorker } from '../../src/sync/wecom/runner.js';
import { createQmxSync, spawnQmxWorker } from '../../src/sync/qmx/runner.js';
import { FILES as QMX_FILES, FOLDER as QMX_FOLDER } from '../../src/sync/qmx/files.js';
import { makeQmxArchive } from '../helpers/qmx-archive.js';
import { codeStamp } from '../../src/sync/stamp.js';
import { FILES, FOLDER } from '../../src/sync/wecom/files.js';
import { makeArchive } from '../helpers/archive.js';
import { boot, LOCAL } from '../helpers/app.js';
import { fixture, freshDbFile, lockFileFromAnotherThread } from '../helpers.js';

/**
 * A sync whose next run never comes by itself: the test starts each run.
 * `spawn` takes the place of the one that starts the thread; `extra` holds
 * any other option of the sync.
 */
function makeSync(t, name, archivePath, spawn, extra = {}) {
  const file = freshDbFile(path.join(fixture(`sync-worker-${name}`), 'gzt.db'));
  const db = openDatabase(file);
  migrate(db);
  const sync = createWecomSync({ db, dbPath: file, archivePath, spawn, setTimer: () => 0, clearTimer: () => {}, ...extra });
  // The thread is ended, and waited for, before the database closes under it.
  t.after(async () => {
    await sync.stop();
    db.close();
  });
  return { db, sync, file };
}

test('the real thread imports the archive into the database file, and follows it', { timeout: 60000 }, async (t) => {
  const made = makeArchive('worker');
  t.after(() => made.db.close());
  made.addUser({ user_id: 10001, name: '张三' });
  made.addConversation({ conversation_id: 'R:1001', conv_type: 'room', name: '安全生产群' });
  for (let i = 0; i < 5; i += 1) made.addMessage({ text: `消息 ${i + 1}，请查收`, sender_id: 10001 });
  const { db, sync } = makeSync(t, 'full', made.file);

  const first = await sync.start();
  assert.equal(first.status, 'ok');
  assert.equal(first.how, 'done');
  assert.equal(first.written, 5);
  assert.equal(first.caughtUp, true);
  // The conversation the rows went to, by the id it has in the database.
  const room = db.prepare('SELECT id FROM conversations').get().id;
  assert.deepEqual(first.conversations, [room]);
  assert.equal(sync.state().status, 'ok');
  assert.deepEqual(sync.state().detail, { messages: 5, conversations: 1, archiveSyncedAt: '2026-11-25 09:00:00' });
  // What the thread wrote, the connection of the main thread reads.
  const stored = db.prepare('SELECT sender_name, c.type AS type FROM messages m JOIN conversations c ON c.id = m.conv_id WHERE m.ext_uid LIKE ?').get('%/message_table/3');
  assert.deepEqual(JSON.parse(JSON.stringify(stored)), { sender_name: '张三', type: 'group' });

  made.addMessage({ text: '新来的一条', sender_id: 10001 });
  made.addMessage({ text: '新来的两条', sender_id: 10001 });
  const second = await sync.runNow();
  assert.equal(second.written, 2);
  assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n, 7);
  const third = await sync.runNow();
  assert.equal(third.written, 0);
});

test('when the archive is not there, the run fails cleanly and says where it looked', { timeout: 60000 }, async (t) => {
  const { sync } = makeSync(t, 'none', path.join(fixture('sync-worker-none'), 'nowhere.db'));
  const outcome = await sync.start();
  assert.equal(outcome.status, 'error');
  assert.equal(outcome.how, 'failed');
  assert.match(sync.state().lastError, /not at .*nowhere\.db/);
  assert.equal(sync.state().status, 'error');
});

test('a thread whose program files are not the ones the workbench started with does not run, and says what to do', { timeout: 60000 }, async (t) => {
  const made = makeArchive('worker-changed');
  t.after(() => made.db.close());
  made.addMessage({ text: '一条' });
  // The workbench started with other files than these (an update applied while it runs): its stamp says store.js was another file.
  const startedWith = codeStamp(FOLDER, FILES).replace(/store\.js=\d+:\d+/, 'store.js=1:1');
  assert.notEqual(startedWith, codeStamp(FOLDER, FILES));
  const { db, sync } = makeSync(t, 'changed', made.file, (data) => spawnWecomWorker({ ...data, codeStamp: startedWith }));
  const outcome = await sync.start();
  assert.equal(outcome.status, 'error');
  assert.equal(outcome.how, 'failed');
  // The file is named as the channel's list names it, from the folder of its thread.
  assert.match(sync.state().lastError, /^the program files of the import changed under the workbench since it started \(\.\.\/store\.js\): restart the workbench$/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n, 0, 'nothing was read');
  // With the files the workbench started with, the same thread runs.
  const right = makeSync(t, 'unchanged', made.file, (data) => spawnWecomWorker({ ...data, codeStamp: codeStamp(FOLDER, FILES) }));
  assert.equal((await right.sync.start()).status, 'ok');
  assert.equal(right.db.prepare('SELECT count(*) AS n FROM messages').get().n, 1);
});

test('while the first import is going on, the main thread keeps answering the health check and the calls of the pages', { timeout: 120000 }, async (t) => {
  const made = makeArchive('worker-busy');
  t.after(() => made.db.close());
  made.addUser({ user_id: 10001, name: '张三' });
  // Enough for three batches.
  for (let i = 0; i < 15000; i += 1) made.addMessage({ text: `消息 ${i + 1}，请查收`, sender_id: 10001 });
  const { db, sync } = makeSync(t, 'busy', made.file);
  const { app } = await boot(t, { db, channels: () => [sync.state()] });
  const session = createSession(db, { ttlMs: 86400_000, via: 'local', now: Date.now() });
  const importing = sync.start();
  // The first batch is in and the thread is at work on the next.
  for (let i = 0; i < 4000 && sync.state().progress === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(sync.state().progress > 0 && sync.state().progress < 1, `the import is going on: ${sync.state().progress}`);
  assert.equal(sync.state().status, 'running');
  const asked = async (url, headers) => {
    const beganAt = Date.now();
    const answer = await app.inject({ url, headers });
    return { answer, ms: Date.now() - beganAt };
  };
  const health = await asked('/api/health');
  assert.equal(health.answer.statusCode, 200);
  // A call with a session, which is every call a page makes.
  const status = await asked('/api/system/status', { host: LOCAL.host, cookie: `${SESSION_COOKIE}=${session.token}` });
  assert.equal(status.answer.statusCode, 200);
  assert.equal(status.answer.json().channels[0].status, 'running');
  // The address of a page: with no front end attached it is the not-found answer, but it is an answer.
  const page = await asked('/system', { host: LOCAL.host });
  assert.ok([200, 503, 404].includes(page.answer.statusCode), String(page.answer.statusCode));
  // The proof is in the answers themselves: the status said "running", so the main thread answered while the thread was at work and not after it.
  // The bound is loose on purpose: the suite runs its files side by side, and a busy machine is slow to answer, not held.
  for (const one of [health, status, page]) assert.ok(one.ms < 5000, `${one.ms} milliseconds`);
  t.diagnostic(`asked while the import was going on: health ${health.ms} ms, status with a session ${status.ms} ms, a page ${page.ms} ms`);
  assert.equal(sync.state().status, 'running', 'the import went on meanwhile');
  assert.equal((await importing).written, 15000);
  assert.equal(sync.state().status, 'ok');
});

test('an archive that another program keeps to itself is a failure of this channel alone, said once, and it recovers by itself', { timeout: 60000 }, async (t) => {
  const made = makeArchive('worker-locked');
  t.after(() => made.db.close());
  made.addMessage({ text: '一条' });
  // A file with a rollback journal is the kind a lock keeps the readers out of.
  made.db.exec('PRAGMA journal_mode = DELETE');
  const audits = [];
  const { db, sync } = makeSync(t, 'locked', made.file, undefined, { audit: (action, detail) => audits.push([action, detail]), busyTimeoutMs: 100 });
  // Another program holds the archive for a moment, as a sync of the archive's own might.
  await lockFileFromAnotherThread(t, made.file, 1500);
  const first = await sync.start();
  assert.equal(first.status, 'error');
  assert.equal(first.how, 'failed');
  assert.match(sync.state().lastError, /database is locked/);
  assert.deepEqual(audits, [['sync.error', 'wecom database is locked']]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n, 0);
  // The workbench itself is none the worse: its database answers, and can be written.
  assert.equal(db.prepare('SELECT 1 AS one').get().one, 1);
  createSession(db, { ttlMs: 1000, via: 'local', now: Date.now() });
  // Once the other program has let go, the next run goes well, and that it is over is said once.
  await new Promise((resolve) => setTimeout(resolve, 2000));
  const second = await sync.runNow();
  assert.equal(second.status, 'ok');
  assert.equal(second.written, 1);
  assert.equal(sync.state().status, 'ok');
  assert.deepEqual(audits, [
    ['sync.error', 'wecom database is locked'],
    ['sync.ok', 'wecom'],
  ]);
});

test('the QMX thread imports a real archive into the workbench, and says how it went', { timeout: 60000 }, async (t) => {
  const made = makeQmxArchive('worker');
  t.after(() => made.db.close());
  made.addPerson({ user_id: 'u-1001', name: '张三' });
  made.addConversation({ conversation_id: 'g-001', conversation_type: 3, name: '一组' });
  for (let i = 0; i < 5; i += 1) made.addMessage({ text: `第 ${i + 1} 句`, sender_id: 'u-1001' });
  const file = freshDbFile(path.join(fixture('sync-worker-qmx'), 'gzt.db'));
  const db = openDatabase(file);
  migrate(db);
  const sync = createQmxSync({ db, dbPath: file, archivePath: made.file, setTimer: () => 0, clearTimer: () => {} });
  t.after(async () => {
    await sync.stop();
    db.close();
  });

  const first = await sync.start();
  assert.deepEqual([first.status, first.how, first.written, first.caughtUp], ['ok', 'done', 5, true]);
  assert.equal(sync.state().channel, 'qmx');
  assert.equal(sync.state().status, 'ok');
  assert.deepEqual(sync.state().detail, { messages: 5, conversations: 1, archiveSyncedAt: '2026-12-09 09:00:00' });
  // What the thread wrote, the connection of the main thread reads.
  const stored = db.prepare("SELECT sender_name, c.type AS type, c.title AS title FROM messages m JOIN conversations c ON c.id = m.conv_id WHERE m.ext_uid = 'uid-0000000000000003'").get();
  assert.deepEqual(JSON.parse(JSON.stringify(stored)), { sender_name: '张三', type: 'group', title: '一组' });

  made.addMessage({ text: '新来的一句', sender_id: 'u-1001' });
  made.addMessage({ text: '新来的两句', sender_id: 'u-1001' });
  const second = await sync.runNow();
  assert.equal(second.written, 2);
  assert.equal(db.prepare("SELECT count(*) AS n FROM messages WHERE channel = 'qmx'").get().n, 7);
  assert.equal((await sync.runNow()).written, 0);
});

test('a QMX thread whose program files are not the ones the workbench started with does not run, and says what to do', { timeout: 60000 }, async (t) => {
  const made = makeQmxArchive('worker-qmx-changed');
  t.after(() => made.db.close());
  made.addMessage({ text: '一句' });
  const startedWith = codeStamp(QMX_FOLDER, QMX_FILES).replace(/sync\.js=\d+:\d+/, 'sync.js=1:1');
  const file = freshDbFile(path.join(fixture('sync-worker-qmx-changed'), 'gzt.db'));
  const db = openDatabase(file);
  migrate(db);
  const sync = createQmxSync({ db, dbPath: file, archivePath: made.file, spawn: (data) => spawnQmxWorker({ ...data, codeStamp: startedWith }), setTimer: () => 0, clearTimer: () => {} });
  t.after(async () => {
    await sync.stop();
    db.close();
  });
  const outcome = await sync.start();
  assert.deepEqual([outcome.status, outcome.how], ['error', 'failed']);
  assert.match(sync.state().lastError, /^the program files of the import changed under the workbench since it started \(sync\.js\): restart the workbench$/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM messages').get().n, 0);
});

test('when the archive of QMX is not there, the run fails cleanly and says where it looked', { timeout: 60000 }, async (t) => {
  const file = freshDbFile(path.join(fixture('sync-worker-qmx-none'), 'gzt.db'));
  const db = openDatabase(file);
  migrate(db);
  const sync = createQmxSync({ db, dbPath: file, archivePath: path.join(fixture('sync-worker-qmx-none'), 'nowhere.db'), setTimer: () => 0, clearTimer: () => {} });
  t.after(async () => {
    await sync.stop();
    db.close();
  });
  const outcome = await sync.start();
  assert.deepEqual([outcome.status, outcome.how], ['error', 'failed']);
  assert.match(sync.state().lastError, /^the QMX archive is not at .*nowhere\.db$/);
});
