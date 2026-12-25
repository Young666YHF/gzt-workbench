import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { fakeImap } from '../helpers/fake-imap.js';
import { fixture, freshDbFile } from '../helpers.js';
import { migrate, openDatabase } from '../../src/db/index.js';
import { codeStamp } from '../../src/sync/stamp.js';
import { readSyncState } from '../../src/sync/store.js';
import { createMailSync } from '../../src/sync/mail/runner.js';
import { FOLDER, FILES } from '../../src/sync/mail/stamp-files.js';

// The real worker thread, the real client, the real sync and the real store against a loopback fake mailbox.
// Nothing here is a mock inside the worker: only the server is a fake, and every message in it is made up.

async function runWorker(t, workerData) {
  const worker = new Worker(path.join(FOLDER, 'worker.js'), { workerData });
  t.after(() => worker.terminate());
  const messages = [];
  worker.on('message', (message) => messages.push(message));
  const exit = await new Promise((resolve, reject) => {
    worker.on('exit', resolve);
    worker.on('error', reject);
  });
  return { messages, exit };
}

function database(name) {
  const dir = fixture(name);
  const file = freshDbFile(path.join(dir, 'gzt.db'));
  const setup = openDatabase(file);
  migrate(setup);
  setup.close();
  return { dir, file };
}

const settings = (server, dir) => ({
  enabled: true,
  host: server.host,
  port: server.port,
  secure: false,
  user: 'owner@example.com',
  clientPassword: 'made-up',
  folders: ['INBOX'],
  inboxPollMs: 300000,
  otherPollMs: 1800000,
  largeBytes: 26214400,
  dailyBytes: 524288000,
  dataDir: path.join(dir, 'mail'),
  tmpDir: path.join(dir, 'tmp'),
});

test('the worker thread reads the fake mailbox from end to end and reports what it wrote', { timeout: 30000 }, async (t) => {
  const server = await fakeImap();
  t.after(() => server.close());
  const { dir, file } = database('mail-worker');
  const { messages, exit } = await runWorker(t, { mail: settings(server, dir), dbPath: file, codeStamp: codeStamp(FOLDER, FILES) });
  assert.equal(exit, 0);
  assert.equal(messages.some((one) => one.type === 'failed'), false, JSON.stringify(messages));
  const done = messages.find((one) => one.type === 'done');
  assert.deepEqual([done.written, done.unparsed, done.caughtUp], [1, 0, true]);
  const db = openDatabase(file);
  try {
    assert.equal(db.prepare("SELECT count(*) AS n FROM messages WHERE channel = 'mail'").get().n, 1);
    assert.equal(db.prepare('SELECT uid, fetch_state FROM mail_meta').get().uid, 42);
    assert.equal(db.prepare('SELECT fetch_state FROM mail_meta').get().fetch_state, 'stored');
    assert.equal(readSyncState(db, 'mail').cursor.folders.INBOX.nextUid, 43);
    assert.equal(readSyncState(db, 'mail').detail.messages, 1);
  } finally {
    db.close();
  }
  for (const forbidden of ['SELECT', 'STORE', 'EXPUNGE', 'APPEND', 'MOVE']) assert.equal(server.commands.some((one) => one.command === forbidden), false, forbidden);
});

test('a worker whose program files are not the ones the workbench started with refuses to run', { timeout: 30000 }, async (t) => {
  const server = await fakeImap();
  t.after(() => server.close());
  const { dir, file } = database('mail-worker-stamp');
  const { messages } = await runWorker(t, { mail: settings(server, dir), dbPath: file, codeStamp: 'nothing like the files' });
  assert.equal(messages.some((one) => one.type === 'done'), false);
  assert.match(messages.find((one) => one.type === 'failed').error, /program files of the import changed/);
  assert.equal(messages.find((one) => one.type === 'failed').restated, undefined, 'a failure before anything changed says nothing of a change');
  assert.equal(server.commands.length, 0, 'it never reached the mailbox');
  const db = openDatabase(file);
  try {
    assert.equal(db.prepare("SELECT count(*) AS n FROM sync_state WHERE channel = 'mail'").get().n, 0);
  } finally {
    db.close();
  }
});

test('one refused password stops the channel: no worker is made again, and the state says the password was refused for good', { timeout: 60000 }, async (t) => {
  const server = await fakeImap({ rejectAuth: true });
  t.after(() => server.close());
  const { dir, file } = database('mail-worker-auth');
  const db = openDatabase(file);
  t.after(() => db.close());
  let spawned = 0;
  const sync = createMailSync({
    db,
    dbPath: file,
    mail: settings(server, dir),
    setTimer: () => 1,
    clearTimer: () => {},
    spawn: (data) => {
      spawned += 1;
      return new Worker(path.join(FOLDER, 'worker.js'), { workerData: data });
    },
  });
  t.after(() => sync.stop());
  const first = await sync.start();
  assert.equal(first.status, 'error');
  assert.equal(first.error, 'mailbox authentication failed');
  // Asked to run again: no worker is made for it.
  const second = await sync.runNow();
  assert.equal(second.status, 'error');
  assert.equal(spawned, 1, 'no worker is made for the second try');
  assert.equal(sync.state().lastError, 'mailbox authentication failed');
  assert.equal(sync.state().authStopped, true, 'and the page is told that it stopped for good');
  // Against a real connection, the password was sent once. Nothing after the first round is allowed to send it again.
  assert.equal(server.logins(), 1);
  const rounds = sync.state().cursor?.folders?.INBOX?.nextUid;
  assert.equal(rounds, undefined, 'the cursor never advanced');
  const verbs = server.commands.map((one) => one.command);
  assert.equal(verbs.includes('LOGIN'), true);
});

test('an original the server refuses to give does not fail the round: its head is kept, the round names the mail, and a later round asks again and stores it once the server gives it', { timeout: 60000 }, async (t) => {
  const made = { refuseBody: true };
  const server = await fakeImap(made);
  t.after(() => server.close());
  const { dir, file } = database('mail-worker-refused');
  const stamp = codeStamp(FOLDER, FILES);
  // Through the real client: the server answers NO to the read of the body, as a server does that will not give one mail.
  const first = await runWorker(t, { mail: settings(server, dir), dbPath: file, codeStamp: stamp });
  assert.equal(first.messages.some((one) => one.type === 'failed'), false, JSON.stringify(first.messages));
  const done = first.messages.find((one) => one.type === 'done');
  let db = openDatabase(file);
  try {
    const id = Number(db.prepare('SELECT message_id AS id FROM mail_meta WHERE uid = 42').get().id);
    assert.deepEqual([done.caughtUp, done.written, done.refusedMessages], [true, 1, [id]], 'the head is a mail that came, and the round names the one it was refused');
    assert.equal(db.prepare('SELECT fetch_state AS state FROM mail_meta WHERE uid = 42').get().state, 'headers');
    assert.equal(readSyncState(db, 'mail').cursor.folders.INBOX.nextUid, 43, 'the cursor passes it');
  } finally {
    db.close();
  }
  // The server gives it after all: the next round asks for that original first and stores it. Both intervals are zero
  // in this direct worker fixture, so the round is due at any hour and even when both runs begin in the same millisecond.
  made.refuseBody = false;
  const second = await runWorker(t, { mail: { ...settings(server, dir), inboxPollMs: 0, otherPollMs: 0 }, dbPath: file, codeStamp: stamp });
  assert.equal(second.messages.some((one) => one.type === 'failed'), false, JSON.stringify(second.messages));
  const again = second.messages.find((one) => one.type === 'done');
  db = openDatabase(file);
  try {
    const id = Number(db.prepare('SELECT message_id AS id FROM mail_meta WHERE uid = 42').get().id);
    assert.deepEqual([again.written, again.refusedMessages], [1, []]);
    assert.equal(db.prepare('SELECT fetch_state AS state FROM mail_meta WHERE uid = 42').get().state, 'stored');
    assert.equal(String(db.prepare('SELECT text FROM messages WHERE id = ?').get(id).text).trim(), 'Please submit the made-up report.');
  } finally {
    db.close();
  }
});

test('a round that fails after it changed what is read says so with its failure: the change is not lost on the pages', { timeout: 60000 }, async (t) => {
  const made = {};
  const server = await fakeImap(made);
  t.after(() => server.close());
  const { dir, file } = database('mail-worker-restated-failed');
  const stamp = codeStamp(FOLDER, FILES);
  const two = { ...settings(server, dir), folders: ['INBOX', '存档'] };
  const first = await runWorker(t, { mail: two, dbPath: file, codeStamp: stamp });
  assert.equal(first.messages.some((one) => one.type === 'done'), true, JSON.stringify(first.messages));
  // The owner reads the mail on the phone: the workbench's copy still says unread, until its next look at the flags.
  let db = openDatabase(file);
  try {
    db.prepare("UPDATE mail_meta SET seen = 0 WHERE folder = 'INBOX'").run();
  } finally {
    db.close();
  }
  // The next round sees it in the flags of INBOX, and then the server refuses the status of the folder after it.
  made.failStatusAt = 2;
  const second = await runWorker(t, { mail: { ...two, inboxPollMs: 1, otherPollMs: 1 }, dbPath: file, codeStamp: stamp });
  const failed = second.messages.find((one) => one.type === 'failed');
  assert.equal(failed.error, 'mailbox server refused a read');
  assert.equal(failed.restated, 1, 'what the round had changed before it failed is said with the failure');
  db = openDatabase(file);
  try {
    assert.equal(db.prepare("SELECT seen FROM mail_meta WHERE folder = 'INBOX'").get().seen, 1, 'the change itself stands');
  } finally {
    db.close();
  }
});
