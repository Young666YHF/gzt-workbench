import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { runBackup, spawnBackupWorker, startBackup } from '../../src/server/jobs/backup.js';
import { openDatabase } from '../../src/db/index.js';
import { fixture, freshDbFile, lockFileFromAnotherThread } from '../helpers.js';

function sourceDb(dir) {
  const file = freshDbFile(path.join(dir, 'src.db'));
  const db = openDatabase(file);
  db.exec('create table t (x integer)');
  db.prepare('insert into t values (1)').run();
  db.close();
  return file;
}

function rowsIn(file) {
  const copy = new DatabaseSync(file, { readOnly: true });
  const n = copy.prepare('select count(*) as n from t').get().n;
  copy.close();
  return n;
}

test('runBackup writes into a fixed slot by renaming and can overwrite the same slot', () => {
  const dir = fixture('backup');
  const dbPath = sourceDb(dir);
  const first = runBackup({ dbPath, backupDir: dir, slots: 4, slotIndex: 0 });
  assert.equal(first.slot, 0);
  assert.equal(path.basename(first.file), 'gzt-backup-0.db');
  assert.equal(rowsIn(first.file), 1);
  const again = runBackup({ dbPath, backupDir: dir, slots: 4, slotIndex: 0 });
  assert.equal(again.bytes, first.bytes);
  assert.equal(existsSync(path.join(dir, 'gzt-backup.inprogress')), false);
});

test('a leftover in-progress file from a crashed run does not block the next backup', () => {
  const dir = fixture('backup-leftover');
  const dbPath = sourceDb(dir);
  writeFileSync(path.join(dir, 'gzt-backup.inprogress'), 'junk');
  const result = runBackup({ dbPath, backupDir: dir, slots: 4, slotIndex: 3 });
  assert.equal(path.basename(result.file), 'gzt-backup-3.db');
  assert.equal(rowsIn(result.file), 1);
  assert.equal(existsSync(path.join(dir, 'gzt-backup.inprogress')), false);
});

test('a leftover half-written backup never takes the place of a good one', () => {
  const dir = fixture('backup-leftover-fails');
  const dbPath = sourceDb(dir);
  const slot = path.join(dir, 'gzt-backup-2.db');
  const inProgress = path.join(dir, 'gzt-backup.inprogress');
  writeFileSync(slot, 'the good backup');
  writeFileSync(inProgress, 'half of a backup');
  // The slot file is not a database, so the copy that was about to be made fails.
  assert.throws(() => runBackup({ dbPath: slot, backupDir: dir, slots: 4, slotIndex: 2 }), /not a database/);
  assert.equal(readFileSync(slot, 'utf8'), 'the good backup');
  // The leftover is emptied where it lies, so the next run overwrites it; nothing is deleted.
  assert.equal(statSync(inProgress).size, 0);
  // The next run then replaces the slot, with a complete copy.
  const result = runBackup({ dbPath, backupDir: dir, slots: 4, slotIndex: 2 });
  assert.equal(result.file, slot);
  assert.equal(rowsIn(slot), 1);
  assert.equal(existsSync(inProgress), false);
});

test('the backup waits for a lock on the source that clears, instead of failing at once', async (t) => {
  // A copy that has just been put back, or a tool looking at the file, can hold the source for a moment.
  const dir = fixture('backup-locked');
  const dbPath = freshDbFile(path.join(dir, 'plain.db'));
  const source = new DatabaseSync(dbPath);
  source.exec('create table t (x integer)');
  source.prepare('insert into t values (7)').run();
  source.close();
  // A second held, and more than half of it asked for: a busy machine may take a moment to get from the lock to the call.
  await lockFileFromAnotherThread(t, dbPath, 1000);
  const started = performance.now();
  const result = runBackup({ dbPath, backupDir: dir, slots: 4, slotIndex: 1 });
  assert.ok(performance.now() - started >= 600, 'it waited for the lock instead of giving up');
  assert.equal(rowsIn(result.file), 1);
});

test('a backup made in a thread of its own writes the same slot, and the main thread gets its turns meanwhile', { timeout: 30000 }, async () => {
  const dir = fixture('backup-thread');
  const dbPath = sourceDb(dir);
  let done = false;
  let turns = 0;
  const loop = () => {
    turns += 1;
    if (!done) setImmediate(loop);
  };
  loop();
  const backup = startBackup({ dbPath, backupDir: dir, slots: 4, slotIndex: 2 });
  const result = await backup.done;
  done = true;
  assert.deepEqual({ slot: result.slot, name: path.basename(result.file), bytes: result.bytes > 0 }, { slot: 2, name: 'gzt-backup-2.db', bytes: true });
  assert.equal(rowsIn(result.file), 1);
  assert.ok(turns > 1, 'the main thread went on turning while the copy was made');
  assert.equal(existsSync(path.join(dir, 'gzt-backup.inprogress')), false);
});

test('a backup that cannot be made says why, and a thread that dies without a word is a failure too', { timeout: 30000 }, async () => {
  const dir = fixture('backup-thread-fail');
  const nowhere = path.join(dir, 'nowhere.db');
  await assert.rejects(startBackup({ dbPath: nowhere, backupDir: dir, slots: 4, slotIndex: 0 }).done, /nowhere\.db|unable to open/);
  assert.equal(existsSync(path.join(dir, 'gzt-backup-0.db')), false);
  // A thread that is ended before it is done, as a stop would end it: said to be ended by the stop, not to have failed.
  const dbPath = sourceDb(dir);
  const ended = startBackup({ dbPath, backupDir: dir, slots: 4, slotIndex: 1 });
  ended.stop();
  const stopped = await ended.done.catch((error) => error);
  assert.match(String(stopped), /ended with code/);
  assert.equal(stopped.byStop, true);
  // A thread that goes without a word, and was not ended: a failure, and not the workbench's doing.
  const quiet = path.join(dir, 'quiet.js');
  writeFileSync(quiet, "import { parentPort } from 'node:worker_threads';\n");
  const died = startBackup({ dbPath, backupDir: dir, slots: 4, slotIndex: 2 }, { spawn: () => new Worker(new URL(`file:///${quiet.replace(/\\/g, '/')}`)) });
  const err = await died.done.catch((error) => error);
  assert.match(String(err), /ended with code/);
  assert.equal(err.byStop, undefined);
});

test('the thread of a backup is given a heap of its own, small: the copy is made by SQLite, not by JavaScript', { timeout: 30000 }, async () => {
  // What the thread is told before it starts, not what it does with it. It is ended at once; and were it to begin its work
  // in spite of that, what it makes is inside a folder of the fixtures, never at the root of a drive.
  const dir = fixture('backup-heap');
  const worker = spawnBackupWorker({ dbPath: path.join(dir, 'nowhere.db'), backupDir: path.join(dir, 'nowhere'), slots: 4, slotIndex: 0 });
  const limits = worker.resourceLimits;
  await worker.terminate();
  assert.equal(limits.maxOldGenerationSizeMb, 48);
});
